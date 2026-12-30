'use strict'
// node eta.cjs src | node eta.cjs packaged
// Set NEONCOMPRESS_BASE_123 to a 1.2.3 development directory containing
// neon-package/built.json, the original build and framepress-source.
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const crypto = require('node:crypto')
const assert = require('node:assert/strict')
const { mediaPrograms } = require('../neoncompress-audit-runtime.cjs')
const { jobEtaSeconds, learningKey, rememberQueueSample } = require('../framepress-source/shared/queue-estimate.ts')
const candidate = process.argv[2] || 'src'
assert(['src', 'packaged'].includes(candidate))
const base = path.resolve(process.env.NEONCOMPRESS_BASE_123 || path.resolve(__dirname, '../..'))
const current = path.resolve(__dirname, '..')
const reference = require(path.join(base, 'neon-package/built.json'))
const build = candidate === 'packaged' ? require('../neon-package/built.json') : reference
const dir = fs.mkdtempSync(path.join(__dirname, 'sample-'))
const source = path.join(dir,'source.mkv')
const fps = 24, seconds = 24
const settings = { preset: 8, crf: 24, bitDepth: 8, params: 'lp=1', tune: 'vq' }
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const ff = (file, args) => cp.execFileSync(file, ['-v', 'error', '-nostdin', '-cpucount', '2', ...args],
  { windowsHide: true, encoding: 'utf8', cwd: dir, timeout: 60000 }).trim()
const round = value => Math.round(value * 10000) / 10000
function summary(rows, key) {
  const delta = rows.map(r => r[key] - r.actual)
  const mean = values => round(values.reduce((a,b) => a+b, 0) / values.length)
  return { estimates: rows.length, meanSignedError: mean(delta), meanAbsoluteError: mean(delta.map(Math.abs)),
    displayMeanAbsoluteError: mean(rows.map(r => Math.abs(Math.ceil(r[key]) - Math.ceil(r.actual)))) }
}
async function encode(old, version) {
  const product = old ? reference : build
  const { ffmpeg, ffprobe } = mediaPrograms(product.archive)
  process.env.FRAMEPRESS_FFMPEG = ffmpeg
  process.env.FRAMEPRESS_FFPROBE = ffprobe
  const root = old ? base : current
  const entry = old || candidate === 'packaged' ? path.join(product.stage, 'app', 'electron') : path.join(root, 'framepress-source/electron')
  const { probeVideo, compressVideo } = require(path.join(entry,'ffmpeg.cjs'))
  const { createEngine } = require(path.join(entry,'engine.cjs'))
  const { createAv1Settings } = require(path.join(root,'framepress-source/shared/av1-settings.ts'))
  const config = createAv1Settings()
  Object.assign(config.video, settings)
  const req = { settings: config, selection: { destination: {template: 'video-' + version}, video: {range:'all'},
    audio: {mode:'all'}, subtitles: {mode:'none'}, metadata: true },
    runtime: {priority:'low',cpuPercent:12,logLevel:'verbose',logFolder:dir} }
  const src = await probeVideo(source, { deferThumbnail:true })
  const key = learningKey(src, config, 1, 12)
  const engine = createEngine()
  const ac = new AbortController()
  const timeout = setTimeout(() => ac.abort(), 90000)
  const trace = [], phases = {}
  const begin = performance.now()
  const control = engine.open(src, req, ac.signal, report => {
    const time = performance.now()
    const t = (time - begin) / 1000
    phases[report.phase] ??= t
    trace.push({ t, phase: report.phase, percent: report.percent, etaSeconds: report.etaSeconds,
      precise: report.etaExactSeconds, encodingComplete: report.encodingComplete, knownDuration: report.knownDuration,
      stageElapsed: report.stageElapsed, stageFrames: report.stageFrames,
      stageTotalFrames: report.stageTotalFrames, age: report.etaAge })
  })
  try {
    const result = await compressVideo(src, dir, req, { signal:ac.signal,control,onSaving(){},onProgress:control.onProgress })
    assert.equal(result.verification.videoFrames, fps * seconds)
    assert.equal(result.verification.verified, true)
    assert(phases.encoding < phases.verifying && phases.verifying < phases.saving && phases.saving < phases.done)
    assert.equal(trace.at(-1).percent,100)
    assert(trace.slice(0,-1).every(row => row.percent < 100))
    const rows = trace.map(r => {
      const report = { ...r, pass: 1, elapsedSeconds: r.t, etaAge:r.age, etaExactSeconds:r.precise }
      const task = { duration: seconds, state: 'encoding', key, passes: 1, verify: true, saving: true, reportedAt: r.t*1000, report }
      const total = jobEtaSeconds(task, {}, task.reportedAt)
      const rounded = jobEtaSeconds({...task, report:{...report, etaExactSeconds:undefined}}, {}, task.reportedAt)
      return { ...r, actual: phases.done-r.t, total, rounded }
    })
    const overlap = rows.filter(r => r.phase==='encoding' && r.etaSeconds>0 && r.total>0 && r.rounded>0)
    assert(overlap.length>=2)
    const stats = { phaseOnly:summary(overlap, 'etaSeconds'), totalRoundedInputs:summary(overlap,'rounded'), total:summary(overlap,'total') }
    console.log(version,stats)
    if (!old) {
      assert(overlap.some(r => r.precise > 0 && r.precise < r.etaSeconds))
      assert(control.stageSeconds.saving>0)
      assert(rows.some(r => r.phase==='verifying' && r.total>0))
      assert(rows.some(r => r.phase==='saving' && r.total>0))
      const history = rememberQueueSample({},key,seconds,1,control.passSeconds,control.stageSeconds)
      assert.equal(history[key+':saving'].secondsPerSave,control.stageSeconds.saving)
    }
    return { phases, stats, passSeconds: control.passSeconds, stageSeconds: control.stageSeconds, rows, frames: result.verification.videoFrames,
      videoHash:ff(ffmpeg,['-i',result.path,'-map','0:v:0','-c:v','copy','-f','hash','-hash','sha256','-']) }
  } finally { clearTimeout(timeout);control.close() }
}
async function main() {
  const {ffmpeg}=mediaPrograms(reference.archive)
  ff(ffmpeg,['-n','-f','lavfi','-i','testsrc2=s=1280x720:r='+fps+':d='+seconds,'-vf','setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709','-c:v','ffv1','-threads','2',source])
  const sha256 = hash(source)
  const after = await encode(false, '124')
  const before = await encode(true, '123')
  assert.equal(sha256,hash(source))
  assert.equal(before.videoHash,after.videoHash)
  const report = { candidate, sha256, settings, seconds, fps, resolution:'1280x720', cpuPercent:12,
    metric: 'Seconds remaining until done at engine notifications in encoding with positive ETA. Display MAE compares both values rounded up to whole seconds.',
    labels: { phaseOnly: '1.2.3 per-pass estimate', totalRoundedInputs: 'full forecast with rounded phase ETA', total: 'full forecast with precision available from engine' },
    before, after }
  fs.writeFileSync(path.join(__dirname,'eta-reverse-'+candidate+'.json'),JSON.stringify(report,(k,v)=>typeof v==='number'?round(v):v,2))
}
main().catch(e=>{ console.error(e);process.exitCode=1 })

