const test = require('node:test')
const assert = require('node:assert/strict')
const { createEngine } = require('../electron/engine.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { learningKey, jobEtaSeconds, queueForecast, rememberQueueSample } = require('../shared/queue-estimate.ts')

function scenario(t, duration, width, height, elapsed) {
  let now = 0, report
  const frames = duration * 24
  const config = createAv1Settings()
  Object.assign(config.video, { preset: 11, crf: 30, params: 'lp=2', bitDepth: 10 })
  const key = learningKey({width, height, fps: 24}, config, 1, 38)
  const engine = createEngine({api:null, clock:()=>now})
  const control = engine.open({}, {}, new AbortController().signal, r=>{ report=r })
  t.after(control.close)
  const live = () => ({key,duration,state:'encoding',verify:true,saving:true,passes:1,reportedAt:now*1000,report})
  const eta = (samples={}) => jobEtaSeconds(live(),samples,now*1000)
  const queue = (samples={}) => queueForecast([live()],1,samples,now*1000)
  control.onProgress(99.99,{phase:'verifying',pass:1,frame:frames})
  control.stageProgress(1)
  now=elapsed-0.15
  control.stageProgress(frames-48)
  assert.equal(Math.ceil(eta()),1)
  assert.equal(Math.ceil(queue().seconds),1)
  now=elapsed
  control.stageProgress(frames)
  assert.equal(report.phase,'verifying')
  assert.equal(report.etaExactSeconds,null)
  return {control,frames,key,eta,queue,live,advance(n){now+=n;engine.tick()}}
}

test('24-min episode: final verification frame does not resurrect the initial 64-second decode budget', t=>{
  const x=scenario(t,1440,1280,720,19.5)
  assert.equal(x.eta(),null)
  assert.equal(x.queue(),null)
  x.advance(1)
  assert.equal(x.eta(),null)
  assert.equal(x.live().report.percent,99.99)
  x.control.onProgress(99.99,{phase:'saving',pass:1,frame:x.frames})
  assert(x.eta()>0)
  x.control.onProgress(100,{phase:'done',pass:1,frame:x.frames})
  assert.equal(x.eta(),null)
})

test('90-min film: no speculative decode countdown while checking audio and subtitles, even if frame count overshoots', t=>{
  const x=scenario(t,5400,848,480,60)
  x.control.stageProgress(x.frames+1)
  assert.equal(x.eta(),null)
  assert.equal(x.queue(),null)
})

test('a learned time for the complete verification stage can still estimate post-video checks', t=>{
  const x=scenario(t,1440,1280,720,19.5)
  const model=rememberQueueSample({},x.key,1440,1,[150],{verifying:21,saving:0.1})
  assert(Math.abs(x.eta(model)-1.6)<0.001)
  assert(Math.abs(x.queue(model).seconds-1.6)<0.001)
})

