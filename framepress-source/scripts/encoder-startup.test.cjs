'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs/promises')
const { promisify } = require('node:util')
const { setImmediate } = require('node:timers/promises')
const modulePath = require.resolve('../electron/ffmpeg.cjs')
const real = require(modulePath)

// Bind the mock only for this copy of the encoder, keeping the real IPC and
// packaged executable available to the separate Electron integration test.
function fixture(failures = [], rejectedTune) {
  const calls = []
  let active = 0, peak = 0
  const original = cp.execFile
  cp.execFile = (...args) => original(...args)
  cp.execFile[promisify.custom] = async (_file, args, options) => {
    const params = args[args.indexOf('-svtav1-params') + 1]
    calls.push({ params, args, timeout: options.timeout })
    peak = Math.max(peak, ++active)
    try {
      await setImmediate()
      if (failures.length) throw Object.assign(new Error('private command'), failures.shift())
      if (rejectedTune !== undefined && params.includes('tune=' + rejectedTune)) throw new Error('unsupported')
      if (args.includes('-pass') && args[args.indexOf('-pass') + 1] === '1') {
        await fs.writeFile(args[args.indexOf('-passlogfile') + 1] + '-0.log', 'first pass', {flag:'wx'})
      }
      return { stderr: 'SVT-AV1 Encoder Lib v4.1.0-259-test' }
    } finally { active-- }
  }
  const saved = require.cache[modulePath]
  try {
    delete require.cache[modulePath]
    return { check: require(modulePath).getEncoderCapabilities, calls, peak: () => peak }
  } finally {
    cp.execFile = original
    require.cache[modulePath] = saved
  }
}

test('a cold start timeout retries once, shares concurrent calls, then caches success', async () => {
  const { check, calls, peak } = fixture([{ killed:true, code:null, signal:'SIGTERM' }])
  const [a,b] = await Promise.all([check(),check()])
  assert.equal(a,b)
  assert.equal(a.available,true)
  assert.deepEqual(calls.map(c=>c.timeout).slice(0,2),[8000,15000])
  assert.equal(calls.length,8)
  assert.equal(a.version,'4.1.0-259-test')
  assert.equal(a.twoPass,true)
  assert.deepEqual(a.tunes,['auto','vq','psnr','ssim','ms-ssim'])
  assert.equal(await check(),a)
  assert.equal(calls.length,8)
  assert.equal(peak(),1)
  for(const {args,params} of calls) {
    assert.equal(args[args.indexOf('-threads')+1],'1')
    assert.equal(args[args.indexOf('-filter_threads')+1],'1')
    assert.equal(args[args.indexOf('-c:v')+1],'libsvtav1')
    assert.match(params,/^lp=1(?::tune=\d+)?$/)
    assert.equal(args[args.indexOf('-i')+1],'color=s=64x64:r=4')
  }
})

test('two failed probes stop automatically and a fresh manual check can succeed', async () => {
  const timeout = {code:'ETIMEDOUT',stderr:'private command'}
  const {check,calls} = fixture([timeout,timeout])
  const failed = await check()
  assert.equal(failed.available,false)
  assert.equal(failed.reason,'timeout')
  assert.equal(calls.length,2)
  assert.doesNotMatch(JSON.stringify(failed),/private/)
  const [a,b] = await Promise.all([check(),check()])
  assert.equal(a,b)
  assert.equal(a.available,true)
  assert.equal(calls.length,9)
})

test('Windows low-memory exits keep the job blocked until a successful recheck', async () => {
  const {check,calls} = fixture([{code:4294967284},{code:-12,stderr:'SvtMalloc[fatal]: allocate memory failed'}])
  const failed=await check()
  assert.equal(failed.available,false)
  assert.equal(failed.reason,'resources')
  assert.equal(failed.code,'-12')
  assert.equal(calls.length,2)
  assert.equal((await check()).available,true)
})

test('permanent startup errors are identified without automatic loops or leaking stderr', async () => {
  for(const [code,reason] of [['ENOENT','installation'],[0xc0000135,'installation'],['EPERM','access'],
      ['EACCES','access'],[0xc0000022,'access'],[0xc000001d,'start'],['ERR_CHILD_PROCESS_STDIO_MAXBUFFER','buffer']]) {
    const {check,calls} = fixture([{code,stderr:'private path', killed:code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}])
    const result = await check()
    assert.equal(result.available,false)
    assert.equal(result.reason,reason)
    assert.equal(result.code,String(code))
    assert.doesNotMatch(JSON.stringify(result),/private/)
    assert.equal(calls.length,1)
    assert.equal((await check()).available,true)
  }
})

test('one unsupported optional tune never blocks the other modes or AV1', async () => {
  const {check} = fixture([],0)
  const result = await check()
  assert.equal(result.available,true)
  assert.deepEqual(result.tunes,['auto','psnr','ssim','ms-ssim'])
  assert.equal(result.twoPass,true)
})

test('the distribution toolchain can run the exact synthetic probes, including both passes', async () => {
  const result = await real.getEncoderCapabilities()
  assert.equal(result.available,true)
  assert.match(result.version,/^\d+\./)
  assert.deepEqual(result.tunes,['auto','vq','psnr','ssim','ms-ssim'])
  assert.equal(result.twoPass,true)
})

