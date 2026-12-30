const assert = require('node:assert/strict')
const { spawnSync, execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const runCommand = require('node:util').promisify(execFile)
const { mediaPrograms, prepareAuditTarget, loadAuditApp, sourceCheckout } = require('../neoncompress-audit-runtime.cjs')

const source = process.env.NEONCOMPRESS_AUDIT_APP || sourceCheckout
const root = process.env.NC124_DEST_UI
const input = [
  { folder: 'a', width: 192, height: 112, language: 'spa', frequency: 480 },
  { folder: 'b', width: 256, height: 144, language: 'eng', frequency: 960 },
]
const filename = 'Época.mkv'
const fileAt = (base, item) => path.join(base, item.folder, filename)
const digest = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex')

async function prepare() {
  const target = await prepareAuditTarget(source)
  const work = await fs.mkdtemp(path.join(__dirname, 'session-'))
  for (const dir of ['profile', 'output', 'temp', 'a', 'b']) await fs.mkdir(path.join(work, dir))
  const temp = path.join(work, 'temp')
  const env = { ...target.environment, NC124_DEST_UI: work, TEMP: temp, TMP: temp, TMPDIR: temp }
  const opts = { windowsHide: true, timeout: 12000, env }
  const { ffmpeg, ffprobe } = mediaPrograms(target.appPath)
  const before = []
  for (const item of input) {
    const file = fileAt(work, item)
    await runCommand(ffmpeg, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `testsrc2=s=${item.width}x${item.height}:r=15`,
      '-f', 'lavfi', '-i', `sine=frequency=${item.frequency}:sample_rate=48000`, '-t', '2',
      '-c:v', 'mpeg4', '-threads:v', '1', '-c:a', 'aac', '-metadata:s:a:0', `language=${item.language}`, file], opts)
    before.push(await digest(file))
  }
  const child = spawnSync(target.executable, [__filename], {
    cwd: target.cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, env,
  })
  if (child.stdout) console.log(child.stdout.trim())
  if (child.stderr) console.error(child.stderr.trim())
  assert.equal(child.status, 0, String(child.error ?? 'failure in Electron'))
  const report = JSON.parse(await fs.readFile(path.join(work, 'ui.json'), 'utf8'))
  assert.deepEqual(await Promise.all(input.map(item => digest(fileAt(work, item)))), before)
  assert.deepEqual((await fs.readdir(path.join(work, 'output'))).sort(), [filename, 'Época_2.mkv'])
  const outputs = []
  for (const row of report.rows) {
    const info = input.find(item => item.folder === row.folder)
    const { stdout } = await runCommand(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', row.path], opts)
    const streams = JSON.parse(stdout).streams
    const [video, audio] = streams
    assert.equal(streams.length, 2)
    assert.equal(video.codec_name, 'av1')
    assert.equal(video.width, info.width)
    assert.equal(video.height, info.height)
    assert.equal(audio.tags.language, info.language)
    await runCommand(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', row.path, '-map', '0:v', '-map', '0:a', '-f', 'null', '-'], opts)
    outputs.push({ name: path.basename(row.path), width: video.width, height: video.height, language: audio.tags.language,
      bytes: (await fs.stat(row.path)).size, decode: true })
  }
  const result = { ...report, outputs, sourceHashesUnchanged: before, artifacts: work }
  await fs.writeFile(path.join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
}

function runElectron() {
  const { app, dialog, ipcMain } = require('electron')
  const { version } = require(path.join(source, 'package.json'))
  assert.equal(version, '1.2.5')
  app.setPath('userData', path.join(root, 'profile'))
  app.setPath('sessionData', path.join(root, 'profile'))
  app.setPath('videos', path.join(root, 'output'))
  app.setPath('temp', path.join(root, 'temp'))
  app.commandLine.appendSwitch('disable-gpu')
  dialog.showOpenDialog = async (_window, options) => {
    assert.equal(options.title, 'Seleccionar videos')
    return { canceled: false, filePaths: input.map(item => fileAt(root, item)) }
  }
  dialog.showMessageBox = async (_window, options) => { throw new Error('Unexpected question: ' + JSON.stringify(options)) }
  dialog.showErrorBox = (title, problem) => { throw new Error(title + ' ' + problem) }
  let window, plan
  const eventLog = [], files = new Map()
  const handle = ipcMain.handle.bind(ipcMain)
  // Observe the real IPC handlers, without changing their requests or results.
  ipcMain.handle = (topic, implementation) => handle(topic, async (event, ...args) => {
    if (topic === 'framepress:compress') {
      assert.ok(plan?.id)
      assert.equal(args[0].destinationPlanId, plan.id)
      assert.ok(plan.rows.some(row => row.videoId === args[0].videoId && row.sequence === args[0].sequence))
      eventLog.push('compress-' + args[0].sequence)
    }
    const result = await implementation(event, ...args)
    if (topic === 'framepress:select-files') {
      for (const video of result.videos) files.set(video.id, path.basename(path.dirname(video.path)))
    }
    if (topic === 'framepress:plan-destinations') {
      plan = result
      assert.deepEqual(await fs.readdir(path.join(root, 'output')), [])
      eventLog.push('preflight-complete')
    }
    return result
  })
  const run = script => window.webContents.executeJavaScript(script, true)
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`)
  async function until(expression, label, timeout = 10000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (await run(`Boolean(${expression})`)) return
      await delay(55)
    }
    throw new Error(label + '\n' + JSON.stringify(eventLog) + '\n' + await run('document.body.innerText'))
  }
  async function verify() {
    await until('window.framepress?.planDestinations && document.querySelector(".nc-origin-choice")', 'app started')
    await run(`(() => {
      localStorage.setItem('framepress-preferences-v1', JSON.stringify({
        general: { language: 'es' }, process: { concurrency: 2 }, advanced: { rememberSources: false, resumeQueue: false }
      }))
      localStorage.setItem('framepress-selection-v1', JSON.stringify({ profile: {
        destination: { sourceFolder: false, template: '{source}', batch: 'rename', uniformCase: false },
        automation: { sourceAction: 'keep', after: 'none' }
      } }))
      localStorage.setItem('framepress-av1-settings', JSON.stringify({
        video: { preset: 11, crf: 30, bitDepth: 8 }, container: { format: 'mkv' }
      }))
    })()`)
    const loaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve))
    window.webContents.reload()
    await loaded
    await until('document.querySelector(".nc-origin-choice:first-child:not(:disabled)") && document.documentElement.lang === "es"', 'preferences')
    await click('.nc-origin-choice:first-child')
    await until('document.querySelectorAll(".queue-row").length === 2', 'input rows')
    await click('.nc-step:nth-child(3)')
    await until('document.querySelectorAll(".nc-review-counts").length === 2 && !document.querySelector(".compress-button").disabled', 'track review')
    await click('.compress-button')
    await until('document.querySelectorAll(".video-result.done").length === 2', 'both completed', 26000)
    assert.equal(files.size, 2)
    assert.equal(eventLog.length, 3)
    assert.equal(eventLog[0], 'preflight-complete')
    assert.deepEqual(eventLog.slice(1).sort(), ['compress-1', 'compress-2'])
    assert.deepEqual(plan.rows.map(r => [r.action, r.reason]), [['create', null], ['rename', 'queue']])
    assert.equal(plan.rows[0].path, path.join(root, 'output', filename))
    assert.equal(plan.rows[1].path, path.join(root, 'output', 'Época_2.mkv'))
    await click('.nc-destination-review summary')
    const summary = await run('document.querySelector(".nc-destination-review").innerText')
    assert.ok(summary.includes('Renombrar') && summary.includes(plan.rows[1].path), summary)
    await fs.writeFile(path.join(root, 'ui.json'), JSON.stringify({
      version, source, eventLog, summary, rows: plan.rows.map(row => ({ ...row, folder: files.get(row.videoId) })),
    }, null, 2))
  }
  const watchdog = setTimeout(() => { console.error('UI test timed out'); app.exit(1) }, 52000)
  app.once('browser-window-created', (_event, current) => {
    window = current
    window.setOpacity(0)
    window.show = () => {}
    window.showInactive = () => {}
    window.webContents.setBackgroundThrottling(false)
    window.webContents.once('did-finish-load', () => verify().then(
      () => { clearTimeout(watchdog); app.quit() },
      error => { clearTimeout(watchdog); console.error(error); app.exit(1) },
    ))
  })
  loadAuditApp(app, source)
}

if (process.versions.electron && root) runElectron()
else prepare().catch(error => { console.error(error); process.exitCode = 1 })
