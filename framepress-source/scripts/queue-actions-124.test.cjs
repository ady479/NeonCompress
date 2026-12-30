const test = require('node:test')
const assert = require('node:assert/strict')
const { stripTypeScriptTypes } = require('node:module')
const vue = require('node:fs').readFileSync(require.resolve('../app.vue'), 'utf8').replace(/\r\n/g, '\n')
function part(a,b) {
  const x = vue.indexOf(a), y = vue.indexOf(b,x)
  assert(x >= 0 && y > x, a)
  return vue.slice(x,y)
}
const ref = value => ({value})
const nil = () => {}
const computed = getter => ({get value(){return getter()}})
const build = [
  part('const pending = computed(', 'const completed = computed('),
  part('function editFromOptions(', 'let stopCommands:'),
  part('function restoreJob(', 'function jobOptions('),
  part('function jobOptions(', 'function saveJob('),
  part('async function waitForQueueSlot(', 'async function finishOutput('),
  part('function finishActiveJobs()', 'function details('),
  part('function appendSelection(', 'function replacedSource('),
  part('function appendSavedQueue(', '\n}\n') + '\n}',
].join('\n')
function setup(count=4) {
  const rows = Array.from({length:count}, (_,i) => ({id:'job'+i,path:'input'+i,state:'ready',sourceVersion:'v'+i,autoEligible:true}))
  const sent = [], saved = [], messages = [], plans = [], actions = []
  const api = {
    planDestinations: async list => { plans.push(list); return {id:'plan'+plans.length,rows:list.map(row=>({...row,action:'create'}))} },
    compress: async job => ({path:job.videoId+'.mkv'}),
    completeQueue: async action => actions.push(action),
    saveRecovery: async list => saved.push(list),
  }
  const opts = {video:{crf:22},container:{format:'mkv'}}
  const env = {
    computed,videos:ref(rows),processing:ref(false),draining:ref(false),planning:ref(false),cancelling:ref(false),retryingFailed:false,
    choosing:ref(false),choosingFolder:ref(false),recovery:ref(),trackReviewBlocked:ref(false),canEditQueue:ref(true),
    desktop:ref(api),folder:ref('out'),encoderUnavailable:ref(false),selectionName:ref('qa'),selection:ref({
      video:{},audio:{mode:'all'},subtitles:{mode:'all'},metadata:true,destination:{single:'overwrite',batch:'overwrite'},
      automation:{autoQueue:true,autoStart:true,after:'folder',sourceAction:'trash'},
    }),
    preferences:ref({general:{afterAction:'folder'},advanced:{rememberSources:true,retries:0},process:{concurrency:2,pauseDiskGB:1}}),
    copyWorkflow:structuredClone,validVideoRange:()=>true,batchSettings:()=>structuredClone(opts),encodingRuntime:()=>({}),
    lastAudioIndices:ref([]),lastSubtitleIndices:ref([]),trackOmissions:ref(false),trackReviews:ref([]),batchSize:ref(0),
    batchFinished:ref(0),batchConcurrency:ref(0),batchProgressEntries:ref([]),destinationChanges:ref([]),selectedDuration:()=>10,
    learningKey:()=>'',monitorAutomaticPause:()=>nil,flushLocalStorage:async()=>{},monitorsResources:()=>true,
    workflowStatus:ref(),manuallyPaused:ref(false),pauseReason:ref(''),activeJobs:new Map(),waitingProgress:(_,a,w)=>({attempt:a,waitingFor:w}),
    classifyFailure:message=>({retryable:true,message}),retryDelay:()=>0,waitForRetry:async()=>true,
    recordFailedOutput:nil,finishOutput:async()=>{},learnFromOutput:nil,notify:m=>messages.push(m),
    nativePauseApplied:ref(false),nativePauseRequest:undefined,applySourceUpdates:nil,autoStartNext:false,
    t:s=>s,writeStorage:nil,queuedSourcesStorage:'queue',rememberedQueue:ref([]),errorText:e=>e.message,
    sourceKey:v=>v.path,indexList:require('../shared/track-indices.cjs').indexList,
    restoreSelectionProfile:structuredClone,restoreAv1Settings:structuredClone
  }
  api.workflowStatus = async()=>({freeGB:5})
  const exec = Function(...Object.keys(env),stripTypeScriptTypes(build) + '\nreturn {runCompression,retryFailedJobs,finishActiveJobs,cancelCompression,appendSelection,appendSavedQueue,failedJobs}')
  const q = exec(...Object.values(env))
  const send = fn => {api.compress=async job=>{sent.push(job);return fn(job)}}
  send(()=>({path:'test.mkv'}))
  return {api,opts,env,rows,plans,sent,messages,saved,actions,send,...q}
}

test('drain completes both running lanes and leaves later and watched sources pending until manual start', async () => {
  const q=setup(), begun=Promise.withResolvers(), release=Promise.withResolvers()
  q.send(async()=>{if(q.sent.length===2) begun.resolve(); await release.promise; return {path:'ok'}})
  const batch=q.runCompression()
  await begun.promise
  q.finishActiveJobs()
  q.appendSelection({videos:[{id:'watched',path:'more',autoEligible:true,sourceVersion:'v'}],errors:[]})
  release.resolve()
  await batch
  assert.deepEqual(q.rows.map(v=>v.state),['done','done','ready','ready'])
  assert.deepEqual(q.sent.map(v=>v.videoId),['job0','job1'])
  assert.deepEqual(q.actions,[])
  assert(q.env.videos.value.slice(2).every(v=>v.reviewBeforeAutomatic))
  await q.runCompression(true)
  assert.equal(q.sent.length,2)
  await q.runCompression()
  assert.equal(q.sent.length,5)
  assert.equal(q.env.activeJobs.size,0)
})
test('drain while pending disk space frees the waiting row and starts no encode',async()=>{
  const q=setup(2)
  q.env.preferences.value.process.concurrency=1
  q.api.workflowStatus=async()=>({freeGB:0})
  let sleeps=0
  // The slot already claimed when the user clicks also has to be released.
  q.api.workflowStatus=async()=>{if (++sleeps===2) q.finishActiveJobs(); return {freeGB:0}}
  await q.runCompression()
  assert.equal(sleeps,2)
  assert.deepEqual(q.rows.map(v=>v.state),['ready','ready'])
  assert.equal(q.rows[0].progress,undefined)
  assert.equal(q.sent.length,0)
})
test('explicit retry uses only checked failures, original sequence and CRF, safe output policy and current folder',async()=>{
  const q=setup(5)
  q.rows[4].queued=false
  q.send(job=>{if(job.sequence===2 || job.sequence===3)throw new Error('IO');return {path:'ok'}})
  await q.runCompression()
  assert.equal(q.failedJobs.value.length,2)
  q.rows[2].queued=false
  q.rows[4].queued=true
  q.opts.video.crf=40
  q.env.folder.value='out-2'
  q.send(()=>({path:'ok'}))
  await q.retryFailedJobs()
  assert.deepEqual(q.plans[1].map(r=>r.videoId),['job1'])
  assert.deepEqual(q.saved[1].map(r=>r.videoId),['job1'])
  assert.equal(q.sent.length,5)
  const job=q.sent.at(-1)
  assert.deepEqual([job.folder,job.sequence,job.expectedSourceVersion,job.settings.video.crf,job.destinationPlanId],['out-2',2,'v1',22,'plan2'])
  assert.equal(job.selection.automation.sourceAction,'keep')
  assert.equal(job.selection.destination.single,'rename')
  assert.deepEqual(q.rows.map(r=>r.state),['done','done','error','done','ready'])
  assert.deepEqual(q.actions,[])
})
test('finish-active takes precedence over an automatic retry even on a retryable failure',async()=>{
  const q=setup(2)
  q.env.preferences.value.process.concurrency=1
  q.env.preferences.value.advanced.retries=2
  q.send(()=>{q.finishActiveJobs();throw new Error('IO')})
  await q.runCompression()
  assert.equal(q.sent.length,1)
  assert.deepEqual(q.rows.map(v=>v.state),['error','ready'])
  assert.equal(q.rows[0].error,'IO')
})
test('preflight dismissal, incomplete plan or cancellation never starts work or overwrites recovery',async()=>{
  for (const mode of ['dismiss','partial','cancel']) {
    const q=setup()
    q.api.planDestinations=async list=>{
      if(mode==='dismiss') throw new Error('dismissed')
      if(mode==='cancel') await q.cancelCompression()
      return {id:'p',rows:mode==='partial'?list.slice(1):list}
    }
    await q.runCompression()
    assert.equal(q.env.processing.value,false)
    assert.equal(q.env.cancelling.value,false)
    assert.equal(q.saved.length,0)
    assert.equal(q.sent.length,0)
    assert.equal(q.messages.length,1)
  }
})
test('reopen carries failure and sequence only for the same version of an input',()=>{
  const q=setup(0)
  const items=[{path:'a',sourceVersion:'v1',failed:true,heldSequence:6},{path:'b',sourceVersion:'v1',failed:true,heldSequence:9}]
  q.appendSavedQueue({videos:[{path:'a',id:'1',sourceVersion:'v1'},{path:'b',id:'2',sourceVersion:'v2'}],errors:[]},items)
  assert.deepEqual(q.failedJobs.value.map(v=>v.id),['1'])
  assert.deepEqual(q.env.videos.value.map(v=>v.heldSequence),[6,undefined])
})
test('partial ETA interpolates an actual time even before verification samples exist',()=>{
  const label=part('const batchEtaLabel = computed(', '  const duration = eta.range')
  assert.match(label,/sin comprobaciones', \{ time \}/)
})
test('retry and reopened queue snapshot the audio and subtitle indices used by last selection, including empty selections',async()=>{
  const q=setup(1)
  q.env.selection.value.audio.mode='last'
  q.env.selection.value.subtitles.mode='last'
  q.env.lastAudioIndices.value=[2]
  q.env.lastSubtitleIndices.value=[]
  q.send(()=>{throw new Error('IO')})
  await q.runCompression()
  const failed=q.rows[0]
  const r=setup(0)
  r.appendSavedQueue({videos:[{path:failed.path,id:failed.id,sourceVersion:'v0'}],errors:[]},
    [{path:failed.path,sourceVersion:'v0',failed:true,jobEdit:structuredClone(failed.failedEdit)}])
  for(const instance of [q,r]){
    instance.env.lastAudioIndices.value=[1]
    instance.env.lastSubtitleIndices.value=[3]
    instance.send(()=>({path:'ok'}))
    await instance.retryFailedJobs()
    const job=instance.sent.at(-1)
    assert.deepEqual(job.lastAudioIndices,[2])
    assert.deepEqual(job.lastSubtitleIndices,[])
    assert.equal(job.selection.audio.mode,'last')
  }
})
test('adding a source after drain does not renumber pending index-based destinations',async()=>{
  const q=setup(3)
  q.env.preferences.value.process.concurrency=1
  q.env.selection.value.destination={batch:'skip',template:'{index}'}
  q.send(()=>{q.finishActiveJobs();return {path:'1.mkv'}})
  await q.runCompression()
  q.appendSelection({videos:[{path:'d',id:'d',sourceVersion:'d',state:'ready'}],errors:[]},{automate:false})
  await q.runCompression()
  assert.deepEqual(q.plans[1].map(job=>job.sequence),[2,3,4])
})
