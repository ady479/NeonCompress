const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createRequire } = require('node:module')

const sourceCheckout = path.join(__dirname, 'framepress-source')

function mediaPrograms(appPath) {
  if (path.basename(appPath).toLowerCase() !== 'app.asar') return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }
  const resources = path.dirname(appPath)
  const kit = path.join(resources, 'motor')
  if (require('node:fs').existsSync(path.join(kit, 'NeonCompress.exe'))) {
    // Test helpers also run ffprobe on its own, outside the installed app.
    // Ensure the shared codec libraries can be found for the test process.
    if (!process.env.PATH.split(path.delimiter).includes(kit)) process.env.PATH = kit + path.delimiter + process.env.PATH
    return { ffmpeg: path.join(kit, 'NeonCompress.exe'), ffprobe: path.join(kit, 'ffprobe', 'NeonCompress.exe') }
  }
  return {
    ffmpeg: path.join(resources, 'motor', 'ffmpeg.exe'),
    ffprobe: path.join(resources, 'motor', 'ffprobe.exe'),
  }
}

async function prepareAuditTarget(source, { renderer = true } = {}) {
  assert(path.isAbsolute(source), 'NEONCOMPRESS_AUDIT_APP must be absolute')
  const appPath = await fs.realpath(source)
  const attributes = await fs.stat(appPath)
  const packaged = attributes.isFile()
  if (packaged) {
    assert.equal(path.basename(appPath).toLowerCase(), 'app.asar')
    assert.equal(path.basename(path.dirname(appPath)).toLowerCase(), 'resources')
    for (const program of Object.values(mediaPrograms(appPath))) {
      assert((await fs.stat(program)).isFile(), `Packaged engine is missing: ${program}`)
    }
  } else {
    assert(attributes.isDirectory())
    if (renderer) await fs.access(path.join(appPath, '.output', 'public', 'index.html'))
    await fs.access(path.join(appPath, 'electron', 'main.cjs'))
  }

  const electronLocation = packaged ? sourceCheckout : appPath
  const executable = createRequire(path.join(electronLocation, 'package.json'))('electron')
  const cwd = packaged ? path.dirname(path.dirname(appPath)) : appPath
  const environment = { ...process.env, NEONCOMPRESS_AUDIT_APP: appPath }
  delete environment.FRAMEPRESS_DEV_URL
  delete environment.FRAMEPRESS_FFMPEG
  delete environment.FRAMEPRESS_FFPROBE
  delete environment.ELECTRON_RUN_AS_NODE
  return { appPath, cwd, executable, environment }
}

function loadAuditApp(app, appPath) {
  const packaged = path.basename(appPath).toLowerCase() === 'app.asar'
  if (packaged) {
    Object.defineProperty(app, 'isPackaged', { configurable: true, value: true })
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: path.dirname(appPath) })
  }
  require(path.join(appPath, 'electron', 'main.cjs'))
  if (packaged) {
    const programs = mediaPrograms(appPath)
    assert.equal(process.env.FRAMEPRESS_FFMPEG, programs.ffmpeg)
    assert.equal(process.env.FRAMEPRESS_FFPROBE, programs.ffprobe)
  }
}

module.exports = { sourceCheckout, mediaPrograms, prepareAuditTarget, loadAuditApp }
