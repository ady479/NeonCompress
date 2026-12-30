const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createEngine } = require('../electron/engine.cjs')
const { spawnSync } = require('node:child_process')
const { probeVideo, compressVideo } = require('../electron/ffmpeg.cjs')
const { getTrackPlan } = require('../electron/ffmpeg.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { sealFile } = require('../electron/file-identity.cjs')
const { videoSegment } = require('../shared/video-segment.cjs')
const { selectedDuration } = require('../shared/queue-progress.ts')
const { selectedNumbers, validateIndices } = require('../shared/job-edit.ts')
const { subtitleTimeline } = require('../electron/subtitle-input.cjs')

test('external ASS offsets, alternate column order and cut use the exact same timeline as export', () => {
  const text = '[Events]\nFormat: Layer, End, Start, Text\nDialogue: 0,0:00:01.50,0:00:00.30,Hi, there'
  const moved = subtitleTimeline(text, 'ass', 6)
  assert.deepEqual(moved.cues, [{ start:310,end:1510 }])
  assert.deepEqual(subtitleTimeline(moved.text,'ass').cues, moved.cues)
  const cut = subtitleTimeline(moved.text,'ass',0,{start:1.509})
  assert.match(cut.text, /0:00:01\.52,0:00:01\.51,Hi, there/)
})

test('SVT preflight rejects invalid tool flags and S-frame modes but accepts flexible ARF positions', async () => {
  const video = { width: 256, height: 144, duration: 5, frameRate:'24/1', audioTracks: [], subtitleTracks: [] }
  async function check(params, blocked) {
    const settings = createAv1Settings()
    settings.video.params = params
    const plan = await getTrackPlan(video, { settings, selection: { audio: { mode:'none' }, subtitles: { mode:'none' } } })
    assert.equal(plan.blocked, blocked, params)
  }
  for (const params of ['enable-dg=5','enable-cdef=5','enable-dlf=3','enable-qm=2','enable-restoration=2',
    'enable-mfmv=2','enable-stat-report=2','enable-kf-tf=2','hbd-mds=3','irefresh-type=0','pred-struct=3',
    'use-fixed-qindex-offsets=3','recode-loop=5','sframe-dist=-1','sframe-mode=5:sframe-dist=2',
    'sframe-posi=0','sframe-mode=2:sframe-posi=1','sframe-mode=0:sframe-dist=2']) await check(params, true)
  for (const params of ['enable-dg=1:enable-cdef=-1:enable-dlf=2:enable-restoration=-1',
    'sframe-mode=3:sframe-posi=1','sframe-mode=4:sframe-dist=2:sframe-posi=1','sframe-dist=0']) await check(params, false)
})

test('SVT rejects incompatible or invalid options before creating the destination', async () => {
  const video = { width: 256, height: 144, duration: 5, frameRate:'24/1', audioTracks: [], subtitleTracks: [] }
  const plan = (patch, picture = {}) => {
    const settings = createAv1Settings()
    Object.assign(settings.video, patch)
    Object.assign(settings.picture, picture)
    return getTrackPlan(video, { settings, selection: { audio: { mode:'none' }, subtitles: { mode:'none' } } })
  }
  for (const params of ['lp=7','lp=1:lp=2','lookahead=999','tile-columns=4:tile-rows=4','startup-mg-size=1','film-grain=51',
    'color-range=2','chroma-sample-position=3','min-qp=42:max-qp=21','content-light=1000','aq-mode=0','gop-constraint-rc=1','sharpness=10000000000']) {
    assert.equal((await plan({ params })).blocked, true, params)
  }
  for (const patch of [{preset:14}, {mode:'crf',twoPass:true}, {bitDepth:12}, {mode:'bitrate',bitrate:0},
    {fps:'1/0'}, {crf:30.3}, {tune:'iq'}, {mode:'bitrate',tune:'ssim'}, {mode:'size',size:0.01}]) {
    assert.equal((await plan(patch)).blocked, true, JSON.stringify(patch))
  }
  for (const picture of [{sizeMode:'fit',width:101},{cropMode:'manual',crop:{bottom:100}},{paddingMode:'manual',padding:{top:1}}]) {
    assert.equal((await plan({}, picture)).blocked, true, JSON.stringify(picture))
  }
  const result = await plan({ params:'lp=1:film-grain=8:film-grain-denoise=0', crf: 16.25 })
  assert.equal(result.blocked, false, JSON.stringify(result.errors))
})

test('NC-10 shared ranges and chapter timeline keep preview and native plan aligned', () => {
  assert.deepEqual(selectedNumbers('2; 4–6, 5', 6), [2,4,5,6])
  for (const invalid of ['', '2-', '3-2', '1–65', '2,5–5000000', '1025']) assert.equal(validateIndices(invalid), false)
  const video = {duration:100,chapters:[{start:-.01,end:30.31},{start:30.31,end:101}]}
  for (const selection of [{range:'time',start:3.14,end:0},{range:'chapters',firstChapter:2,lastChapter:0}]) {
    assert.equal(selectedDuration(video,selection),videoSegment(video,selection).duration)
  }
  assert.throws(()=>videoSegment(video,{range:'time',start:1,end:NaN}))
})

test('Windows keeps the verified bytes read-only until recycling finishes and unlocks after errors', async t => {
  if (process.platform !== 'win32') return t.skip('Windows only')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nc-guard-'))
  t.after(() => fs.rm(root, {force:true,recursive:true}))
  const file=path.join(root,'Final 🎞.mkv')
  const engine=createEngine()
  await fs.writeFile(file,'synthetic')
  const before=await sealFile(file)
  const unlock=engine.lockOutput(file)
  assert(unlock)
  try {
    assert.deepEqual(await sealFile(file), before)
    await assert.rejects(fs.rename(file,path.join(root,'new.mkv')), /EPERM|EBUSY|EACCES/)
    await assert.rejects(fs.writeFile(file, 'changed'), /EPERM|EBUSY|EACCES/)
    assert.equal(await fs.readFile(file,'utf8'),'synthetic')
  } finally { unlock() }
  await fs.writeFile(file,'changed')
  assert.notDeepEqual(await sealFile(file),before)
  assert.equal(engine.lockOutput(path.join(root,'missing')),null)
})

test('flat 128px automatic super-resolution completes with guarded parallelism after scaling', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nc-superres-'))
  t.after(() => fs.rm(root, { force: true, recursive: true }))
  const file = path.join(root, 'black.mkv')
  const fixture = spawnSync(process.env.FRAMEPRESS_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=s=256x256:r=24:d=2',
    '-pix_fmt', 'yuv420p10le', '-c:v', 'ffv1', file,
  ], { windowsHide: true })
  assert.equal(fixture.status, 0)
  const input = await sealFile(file)
  const video = await probeVideo(file, { deferThumbnail: true })
  const settings = createAv1Settings()
  Object.assign(settings.video, { preset: 8, crf: 35, bitDepth: 10, params: 'superres-mode=4:lp=2' })
  const request = { settings, selection: { video: { range: 'all' }, audio: { mode: 'none' },
    subtitles: { mode: 'none' }, destination: { template: 'result' } } }
  assert.equal((await getTrackPlan(video, request)).blocked, false)
  Object.assign(settings.picture, { sizeMode: 'manual', width: 128, height: 128 })
  assert.equal((await getTrackPlan(video, request)).blocked, true)
  settings.video.params = 'superres-mode=4'
  assert.equal((await getTrackPlan(video, request)).blocked, false)
  let actualParams
  const control = {
    now: () => performance.now() / 1000, checkpoint: async () => {},
    track(child) {
      const index = child.spawnargs.indexOf('-svtav1-params')
      if (index >= 0) actualParams = child.spawnargs[index + 1]
    },
  }
  const result = await compressVideo(video, root, request, {
    signal: AbortSignal.timeout(20000), onProgress() {}, onSaving() {}, control,
  })
  assert.match(actualParams, /(?:^|:)lp=1(?::|$)/)
  assert.equal(result.verification.verified, true)
  assert.equal(result.verification.width, 128)
  assert.equal(result.verification.videoFrames, 48)
  assert.deepEqual(await sealFile(file), input)
})

test('diagnostic abort while verifying and before publication never touches a previous result', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nc-stop-'))
  t.after(() => fs.rm(root, {force:true,recursive:true}))
  const file = path.join(root, 'input.mkv'), target = path.join(root, 'prior.mkv')
  const fixture = spawnSync(process.env.FRAMEPRESS_FFMPEG || 'ffmpeg', [
    '-v','error','-nostdin','-f','lavfi','-i','testsrc2=s=160x96:r=24:d=2','-c:v','ffv1',file,
  ], { windowsHide:true, encoding:'utf8', timeout:20000 })
  assert.equal(fixture.status,0,fixture.stderr)
  await fs.writeFile(target,'previous')
  const input = await sealFile(file)
  const video = await probeVideo(file,{deferThumbnail:true})
  const settings = createAv1Settings()
  Object.assign(settings.video,{preset:11,params:'lp=1'})
  settings.audio.tracks = []
  const request = { settings, selection:{video:{range:'all'}, audio:{mode:'none'}, subtitles:{mode:'none'},
    destination:{template:'prior',single:'overwrite',batch:'overwrite'}} }
  for (const phase of ['verifying','publishing']) {
    const stop = new AbortController()
    let verifying = false, interrupted = false
    const cancel = () => { interrupted = true; stop.abort() }
    const control = {
      now:()=>performance.now()/1000, checkpoint:async()=>stop.signal.throwIfAborted(),
      track:child=>{ if (phase === 'verifying' && verifying && child.pid) cancel() },
    }
    await assert.rejects(compressVideo(video,root,request,{
      control, signal:stop.signal, resolveConflict:async()=>'overwrite', onSaving(){},
      onProgress(_,detail){ if(detail.phase==='verifying') verifying=true },
      preparePublication:async()=>{ if (phase==='publishing') cancel() },
    }))
    assert(interrupted, phase)
    assert.deepEqual(await sealFile(file),input)
    assert.equal(await fs.readFile(target,'utf8'),'previous')
    assert.deepEqual((await fs.readdir(root)).sort(),['input.mkv','prior.mkv'])
  }
})
