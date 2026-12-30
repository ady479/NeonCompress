const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')
const { setTimeout: delay } = require('node:timers/promises')
const { watchInputFolder, clearWatchState, watchedMedia } = require('../electron/runtime.cjs')

async function until(check) {
  const end = Date.now() + 8000
  while (!(await check())) {
    if (Date.now() > end) throw new Error('Timed out waiting for watch state')
    await delay(40)
  }
}
async function fixture(t) {
  const profile = await fs.mkdtemp(path.resolve(__dirname, '../../watch-case-'))
  const media = new Map(), legacy = new Map(), imported = [], errors = []
  const cache = path.join(profile, 'watch-state-v1.json')
  let stop
  function scan() {
    return [...media].map(([target, signature]) => ({ path: target, signature, legacySignature: legacy.get(target), output: target.startsWith('output') }))
  }
  async function run(folder = 'A', ingest, persistent = true) {
    stop?.()
    stop = await watchInputFolder(path.join(profile, folder), 'poll', scan, ingest ?? (files => {
      imported.push(...files.map(entry => entry.path))
    }), error => errors.push(error), { cacheFolder: persistent ? profile : undefined, settleTime: 45, pollInterval: 25 })
  }
  t.after(async () => {
    stop?.()
    await clearWatchState(profile)
    await fs.rmdir(profile)
    assert.deepEqual(errors, [])
  })
  const read = () => fs.readFile(cache, 'utf8')
  return {
    media, legacy, imported, profile, read, run, stop: () => stop(),
    saved: expected => until(async () => JSON.parse(await read()).files.length === expected),
  }
}

test('baseline, live arrival, two closures, offline arrivals and new directory', async t => {
  const f = await fixture(t)
  f.media.set('original.mkv', 'v1')
  await f.run()
  f.media.set('live.mkv', 'v1')
  await f.saved(2)
  f.stop()
  assert.deepEqual(f.imported, ['live.mkv'])
  f.media.set('closed.mkv', 'partial')
  await f.run()
  assert.deepEqual(f.imported, ['live.mkv'])
  f.media.set('closed.mkv', 'complete')
  await f.saved(3)
  f.stop()
  assert.deepEqual(f.imported, ['live.mkv', 'closed.mkv'])
  f.media.set('second.mkv', 'v1')
  f.media.set('original.mkv', 'v2')
  await f.run()
  await f.saved(4)
  assert.deepEqual(f.imported, ['live.mkv', 'closed.mkv', 'original.mkv', 'second.mkv'])
  assert.doesNotMatch(await f.read(), /original|\.mkv|closed|complete/)
  f.media.clear()
  f.media.set('prior-to-switch.mkv', 'v1')
  await f.run('B')
  await f.saved(1)
  await delay(120)
  assert.equal(f.imported.length, 4)
  f.stop()
  await clearWatchState(f.profile)
  await assert.rejects(f.read(), { code: 'ENOENT' })
  await f.run('B', undefined, false)
  f.media.set('after-switch.mkv', 'v1')
  await until(() => f.imported.length === 5)
  await assert.rejects(f.read(), { code: 'ENOENT' })
})

test('temporary folders, partial files and previously published results cannot feed the queue', async t => {
  const f = await fixture(t)
  await f.run()
  for (const target of ['clip.part.mkv', 'clip.part_2.mkv', 'clip.mkv.part', '.NeonCompress-AB/CD.mkv', 'C:\\.framepress-1\\movie.mkv']) {
    assert.equal(watchedMedia(target), false)
    f.media.set(target, 'v1')
  }
  f.media.set('output.mkv', 'complete')
  f.media.set('movie.part2.mkv', 'v1')
  await f.saved(2)
  assert.deepEqual(f.imported, ['movie.part2.mkv'])
  await f.run()
  await delay(140)
  assert.deepEqual(f.imported, ['movie.part2.mkv'])
})

test('legacy fingerprints migrate without reimport, then notice changed file versions', async t => {
  const f = await fixture(t)
  f.media.set('ordinary.mkv', 'old-inode-size-mtime')
  await f.run()
  await f.saved(1)
  f.stop()
  f.legacy.set('ordinary.mkv', 'old-inode-size-mtime')
  f.media.set('ordinary.mkv', 'new-precise-version')
  await f.run()
  await delay(120)
  assert.deepEqual(f.imported, [])
  // The precision stamp can change even if the old tuple is identical.
  f.media.set('ordinary.mkv', 'same-inode-size-mtime-new-ctime')
  await until(() => f.imported.length === 1)
  assert.deepEqual(f.imported, ['ordinary.mkv'])
  await f.saved(1)
  f.stop()
  await f.run()
  await delay(120)
  assert.deepEqual(f.imported, ['ordinary.mkv'])
})

test('bounded retry after sharing errors, then ignore that exact signature and accept a later change', async t => {
  const f = await fixture(t)
  let attempts = 0
  await f.run('A', files => {
    ++attempts
    return { failures: files.map(entry => entry.path) }
  })
  f.media.set('corrupt.mp4', 'v1')
  await f.saved(1)
  await delay(140)
  assert.equal(attempts, 3)
  f.stop()
  f.media.set('corrupt.mp4', 'v2')
  await f.run()
  await f.saved(1)
  assert.deepEqual(f.imported, ['corrupt.mp4'])
})

test('turning off retention during ingestion cannot recreate cleared ledger', async t => {
  const f = await fixture(t)
  let unblock
  await f.run('A', () => new Promise(resolve => { unblock = resolve }))
  f.media.set('pending.mkv', 'v1')
  await until(() => unblock)
  f.stop()
  await clearWatchState(f.profile)
  unblock()
  await delay(100)
  await assert.rejects(f.read(), { code: 'ENOENT' })
})
