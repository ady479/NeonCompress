'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')
const exec = promisify(require('node:child_process').execFile)
const { probeVideo, compressVideo } = require('../electron/ffmpeg.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const encoder = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const reader = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const run = (binary, args) => exec(binary, ['-v', 'error', ...args], { windowsHide: true, timeout: 30000 })

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nc-fault-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, '源 [error] – control.mkv')
  await run(encoder, ['-nostdin', '-n', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=4',
    '-metadata', 'title=[error] sample', '-threads', '1', '-c:v', 'ffv1', '-level', '3', '-slicecrc', '1', file])
  const { stdout } = await run(reader, ['-show_packets', '-show_entries', 'packet=pos,size', '-of', 'json', file])
  const { packets } = JSON.parse(stdout)
  assert.equal(packets.length, 96)
  const settings = createAv1Settings()
  Object.assign(settings.video, { preset: 11, crf: 30, params: 'lp=1', bitDepth: 8 })
  return { root, file, packets, request: {
    settings, runtime: { priority: 'low', logFolder: root, logLevel: 'minimal' },
    selection: { destination: { template: 'result', single: 'overwrite', batch: 'overwrite' },
      video: { range: 'all' }, audio: { mode: 'none' }, subtitles: { mode: 'none' } },
  } }
}

function compress(video, root, request, hooks = {}) {
  return compressVideo(video, root, request, {
    signal: AbortSignal.timeout(30000), onProgress() {}, onSaving() {}, resolveConflict: async () => 'overwrite', ...hooks,
  })
}

test('damaged input must not be certified even if demux or decode reports success and duration matches', async t => {
  const { root, file, request, packets } = await fixture(t)
  const original = await fs.readFile(file)
  const reference = await compress(await probeVideo(file, { deferThumbnail: true }), root, request)
  assert.equal(reference.verification.videoFrames, 96)
  const good = await fs.readFile(reference.path)
  for (const fault of ['crc', 'lostCluster', 'cutTail']) {
    const data = Buffer.from(original)
    const offset = Number(packets[48].pos)
    if (fault === 'crc') data[offset + 28] ^= 255
    if (fault === 'lostCluster') data.fill(0, offset, offset + Number(packets[48].size))
    const damaged = fault === 'cutTail' ? data.subarray(0, Number(packets[95].pos) + 50) : data
    const source = path.join(root, fault + '.mkv')
    await fs.writeFile(source, damaged)
    const video = await probeVideo(source, { deferThumbnail: true })
    let saving = false
    request.runtime.logLevel = fault === 'lostCluster' ? 'verbose' : 'minimal'
    await assert.rejects(compress(video, root, request, { onSaving() { saving = true } }), /errores al leer|completar la compresión/)
    assert.equal(saving, false)
    assert.deepEqual(await fs.readFile(reference.path), good)
    assert.deepEqual(await fs.readFile(source), damaged)
  }
  assert.deepEqual(await fs.readFile(file), original)
})

test('a different AV1 video of equal duration swapped in when verification begins must not be published', async t => {
  const { root, file, request } = await fixture(t)
  const sync = require('node:fs')
  const alt = path.join(root, 'other.mkv')
  await run(encoder, ['-nostdin', '-n', '-f', 'lavfi', '-i', 'color=red:s=160x96:r=24:d=4',
    '-metadata', 'title=[error] sample', '-threads', '1', '-c:v', 'ffv1', '-level', '3', alt])
  const old = await compress(await probeVideo(alt, { deferThumbnail: true }), root, request)
  const bytes = await fs.readFile(old.path)
  request.selection.destination.template = 'fresh'
  const input = await fs.readFile(file)
  const video = await probeVideo(file, { deferThumbnail: true })
  let swapped = false
  await assert.rejects(compress(video, root, request, {
    onProgress(n, detail) {
      if (detail?.phase !== 'verifying' || swapped) return
      const dir = sync.readdirSync(root).find(item => item.startsWith('.NeonCompress-'))
      sync.writeFileSync(path.join(root, dir, 'video.mkv'), bytes)
      swapped = true
    },
  }), /salida cambió/i)
  assert(swapped)
  await assert.rejects(fs.stat(path.join(root, 'fresh.mkv')), { code: 'ENOENT' })
  assert.deepEqual(await fs.readFile(old.path), bytes)
  assert.deepEqual(await fs.readFile(file), input)
})

test('a verified overwrite preserves the new creation time despite a recently displaced namesake', async t => {
  const { root, file, request } = await fixture(t)
  const dest = path.join(root, 'result.mkv')
  await fs.writeFile(dest, 'previous')
  const old = await fs.stat(dest, { bigint: true })
  const video = await probeVideo(file, { deferThumbnail: true })
  const result = await compress(video, root, request)
  assert.equal(result.path, dest)
  assert.equal(result.verification.videoFrames, 96)
  assert.equal((await fs.stat(dest)).size, result.size)
  assert.notEqual((await fs.stat(dest, { bigint: true })).birthtimeNs, old.birthtimeNs)
  assert(!(await fs.readdir(root)).some(name => name.startsWith('.NeonCompress-')))
})

test('interruption of a real encoder child never commits a result and releases the work directory', async t => {
  const { root, file, request } = await fixture(t)
  const input = await fs.readFile(file)
  const video = await probeVideo(file, { deferThumbnail: true })
  let interrupted = false
  let child
  await assert.rejects(compress(video, root, request, { control: {
    checkpoint: async () => {},
    track(process) {
      if (!process.spawnargs.includes('libsvtav1')) return
      child = process
      interrupted = child.kill()
    },
  } }))
  assert(interrupted)
  assert(child.exitCode !== null || child.signalCode !== null)
  assert.deepEqual(await fs.readFile(file), input)
  assert(!(await fs.readdir(root)).some(name => name === 'result.mkv' || name.startsWith('.NeonCompress-')))
})
