const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const { writeFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { fileIdentity, fileVersion, sealFile, samePublishedFile } = require('../electron/file-identity.cjs')
const { claimRenamed, destinationFolder, discoverVideos, matchesVideo, publishOutput, resolveOutput } = require('../electron/selection.cjs')
const { createPathAuthority, watchedMedia } = require('../electron/runtime.cjs')
const { createRecovery } = require('../electron/recovery.cjs')
const { createPreviewReceipts } = require('../electron/preview-receipts.cjs')

const temp = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(temp, 'neoncompress-file-integrity-'))
  t.after(() => fs.rm(directory, { force: true, recursive: true }))
  return directory
}

test('new same-size editing with the same mtime requires fresh overwrite consent', async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'prueba.mkv')
  const staged = path.join(dir, 'staged.mkv')
  const mtime = new Date(Date.UTC(2022, 0, 1))
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'before approval')])
  await fs.utimes(output, mtime, mtime)
  let requests = 0
  const confirm = async () => ++requests === 1 ? 'overwrite' : 'rename'
  const approval = await resolveOutput(output, 'overwrite', [], confirm)
  const original = await fileVersion(output)
  await fs.writeFile(output, 'after! approval')
  await fs.utimes(output, mtime, mtime)
  assert.notEqual(await fileVersion(output), original)
  const renamed = await publishOutput(staged, output, 'overwrite', approval, [], confirm)
  assert.equal(renamed, path.join(dir, 'prueba_2.mkv'))
  assert.equal(requests, 2)
  assert.equal(await fs.readFile(output, 'utf8'), 'after! approval')
})

test('a change during displacement is restored and never replaced under stale consent', async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'original.mkv')
  const staged = path.join(dir, 'encoded.mkv')
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'before approval')])
  const approved = await resolveOutput(output, 'overwrite', [], async () => 'overwrite')
  const stagedSeal = await sealFile(staged)
  let mutated = false
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => {
    if (from === output && !mutated) {
      mutated = true
      await fs.writeFile(output, 'after! approval')
    }
    return rename(from, to)
  })
  const transaction = {
    check() {},
    prepare() {},
    async commit(target) { assert.ok(samePublishedFile(stagedSeal, await sealFile(target))) },
  }
  const result = await publishOutput(staged, output, 'overwrite', approved, [], async () => 'rename', undefined, undefined, transaction)
  assert.equal(result, path.join(dir, 'original_2.mkv'))
  assert.equal(await fs.readFile(output, 'utf8'), 'after! approval')
  assert.ok(!(await fs.readdir(dir)).some(name => name.startsWith('.NeonCompress-previous-')))
})

test('a newly authorized source is protected before displacing an approved destination', async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'original.mkv')
  const staged = path.join(dir, 'encoded.mkv')
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'newly selected source')])
  const approved = await resolveOutput(output, 'overwrite', [], async () => 'overwrite')
  let protectedFiles = []
  const transaction = {
    check() {},
    prepare(_target, previous) { if (previous) protectedFiles = [output] },
    commit() {},
  }
  const target = await publishOutput(staged, output, 'overwrite', approved, () => protectedFiles,
    async () => assert.fail('new source must go directly to rename'), undefined, undefined, transaction)
  assert.equal(target, path.join(dir, 'original_2.mkv'))
  assert.equal(await fs.readFile(output, 'utf8'), 'newly selected source')
})

test('failed claim preserves the previous destination and exact storage error', async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'original.mkv')
  const staged = path.join(dir, 'encoded.mkv')
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'existing destination')])
  const approval = await resolveOutput(output, 'overwrite', [], async () => 'overwrite')
  const link = fs.link
  t.mock.method(fs, 'link', (from, to) => from === staged
    ? Promise.reject(Object.assign(new Error('Synthetic device full'), { code: 'ENOSPC' }))
    : link(from, to))
  await assert.rejects(publishOutput(staged, output, 'overwrite', approval, []), { code: 'ENOSPC' })
  assert.equal(await fs.readFile(output, 'utf8'), 'existing destination')
  assert.equal(await fs.readFile(staged, 'utf8'), 'encoded bytes')
})

test('Windows no-hardlink fallback atomically moves a new name and protects an existing output', {
  skip: process.platform !== 'win32',
}, async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'pruéba 😀.mkv')
  const staged = path.join(dir, 'staged.mkv')
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'existing destination')])
  const original = await sealFile(staged)
  const link = fs.link
  t.mock.method(fs, 'link', (from, to) => from === staged
    ? Promise.reject(Object.assign(new Error('Synthetic unsupported link'), { code: 'ENOTSUP' }))
    : link(from, to))
  const result = await claimRenamed(staged, output)
  assert.equal(result, path.join(dir, 'pruéba 😀_2.mkv'))
  assert.equal(await fs.readFile(output, 'utf8'), 'existing destination')
  assert.equal(await fileIdentity(staged), null)
  assert.ok(samePublishedFile(original, await sealFile(result)))
})

test('Windows no-hardlink publication supports a long Unicode destination', {
  skip: process.platform !== 'win32',
}, async t => {
  const dir = await fixture(t)
  const long = path.join(dir, ...['á', 'β', 'ç'].map(letter => letter.repeat(72)))
  await fs.mkdir(long, { recursive: true })
  const staged = path.join(long, 'staged.mkv')
  const output = path.join(long, 'resultado 😀.mkv')
  assert.ok(output.length > 260)
  await fs.writeFile(staged, 'encoded bytes')
  const link = fs.link
  t.mock.method(fs, 'link', (from, to) => from === staged
    ? Promise.reject(Object.assign(new Error('Synthetic unsupported link'), { code: 'ENOTSUP' }))
    : link(from, to))
  assert.equal(await claimRenamed(staged, output), output)
  assert.equal(await fs.readFile(output, 'utf8'), 'encoded bytes')
})

test('an unavailable overwrite target remains untouched without publishing staged bytes', async t => {
  const dir = await fixture(t)
  const output = path.join(dir, 'locked.mkv')
  const staged = path.join(dir, 'encoded.mkv')
  await Promise.all([fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'existing destination')])
  const approval = await resolveOutput(output, 'overwrite', [], async () => 'overwrite')
  const rename = fs.rename
  t.mock.method(fs, 'rename', (from, to) => from === output
    ? Promise.reject(Object.assign(new Error('Synthetic sharing violation'), { code: 'EBUSY' }))
    : rename(from, to))
  await assert.rejects(publishOutput(staged, output, 'overwrite', approval, []), { code: 'EBUSY' })
  assert.equal(await fs.readFile(output, 'utf8'), 'existing destination')
  assert.equal(await fs.readFile(staged, 'utf8'), 'encoded bytes')
})

test('disk journal recognizes the exact published file after interruption and preserves ambiguous targets for review', async t => {
  const dir = await fixture(t)
  const input = path.join(dir, 'source.mkv')
  const staged = path.join(dir, 'staged.mkv')
  const output = path.join(dir, 'output.mkv')
  await Promise.all([fs.writeFile(input, 'source video'), fs.writeFile(staged, 'encoded bytes')])
  const video = { path: input, sourceVersion: await fileVersion(input) }
  const authority = {
    async rememberSources() {},
    async findSources() { return [video] },
    async restoreFolder() { return dir },
  }
  const journal = () => createRecovery(dir, { knownFiles: new Map([['source', video]]), authority, fileVersion })
  const options = { settings: { video: {} }, folder: dir, selection: { automation: {}, destination: {} },
    batchSize: 1, lastAudioIndices: [], lastSubtitleIndices: [], runtime: {} }
  const open = journal()
  await open.save([{ videoId: 'source', sequence: 1 }], options)
  const prepared = await sealFile(staged)
  await open.prepare(video, 1, output, prepared)
  assert.equal((await journal().load()).items[0].sourceVersion, video.sourceVersion)
  await fs.rename(staged, output)
  const loaded = await journal().load()
  assert.deepEqual(loaded.items, [])
  assert.deepEqual(loaded.committed, [{ path: input }])
  assert.deepEqual(loaded.affected, [{ path: input }])
  await fs.writeFile(output, 'external change')
  const changed = await journal().load()
  assert.equal(changed.changed, 1)
  assert.deepEqual(changed.items, [])
  assert.deepEqual(changed.committed, [])
  assert.equal(await fs.readFile(output, 'utf8'), 'external change')
})

test('a crash after displacement restores the previous file without claiming an unverified output', async t => {
  const dir = await fixture(t)
  const input = path.join(dir, 'source.mkv')
  const staged = path.join(dir, 'staged.mkv')
  const output = path.join(dir, 'output.mkv')
  const backup = path.join(dir, '.NeonCompress-previous-be69814c-cea4-4c54-9296-bdbe4832cfdd')
  await Promise.all([fs.writeFile(input, 'source video'), fs.writeFile(staged, 'encoded bytes'), fs.writeFile(output, 'previous output')])
  const video = { path: input, sourceVersion: await fileVersion(input) }
  const authority = { async rememberSources() {}, async findSources() { return [video] }, async restoreFolder() { return dir } }
  const journal = () => createRecovery(dir, { knownFiles: new Map([['source', video]]), authority, fileVersion })
  const open = journal()
  await open.save([{ videoId: 'source', sequence: 1 }], { settings: { video: {} }, folder: dir,
    selection: { automation: {}, destination: {} }, batchSize: 1, lastAudioIndices: [], lastSubtitleIndices: [], runtime: {} })
  await open.prepare(video, 1, output, await sealFile(staged), { path: backup, seal: await sealFile(output) })
  await fs.rename(output, backup)
  assert.equal(await fileIdentity(output), null)
  assert.equal((await journal().load()).items.length, 1)
  assert.equal(await fs.readFile(output, 'utf8'), 'previous output')
  assert.equal(await fileIdentity(backup), null)
})

test('the tolerant desktop recovery keeps a quarantined copy and persists a manual-review marker', async t => {
  const dir = await fixture(t)
  const pathToJournal = path.join(dir, 'recovery-v1.json')
  const start = () => createRecovery(dir, { knownFiles: new Map(), authority: {}, fileVersion })
  await fs.writeFile(pathToJournal, '{"torn":')
  const recovery = await start().load({ tolerant: true })
  assert.deepEqual(recovery, { invalid: true, items: [], changed: 0, committed: [], affected: [] })
  assert.equal(await fileIdentity(pathToJournal), null)
  const preserved = (await fs.readdir(dir)).find(name => name.startsWith('recovery-v1.json.corrupt-'))
  assert.equal(await fs.readFile(path.join(dir, preserved), 'utf8'), '{"torn":')
  assert.deepEqual(await start().load({ tolerant: true }), recovery)
  await assert.rejects(start().load(), /dañada/)
  await start().clear()
  assert.equal(await start().load({ tolerant: true }), null)
  assert.equal(await fs.readFile(path.join(dir, preserved), 'utf8'), '{"torn":')
})

test('folder ingestion and watcher share exclusions, but explicit partials remain reviewable', async t => {
  const dir = await fixture(t)
  const files = ['clean.mkv', 'other.mp4', 'result.part.mkv', 'result.part_2.mkv', 'result.mkv.part']
  await Promise.all(files.map(name => fs.writeFile(path.join(dir, name), 'synthetic')))
  const entries = await discoverVideos([dir], { selection: { extensions: 'mkv' } })
  assert.deepEqual(entries.map(row => path.basename(row.path)), ['clean.mkv'])
  const partial = path.join(dir, 'result.part.mkv')
  const after = path.join(dir, 'result.mkv.part')
  assert.equal(watchedMedia(partial), false)
  assert.deepEqual(await discoverVideos([partial], {}), [{ path: partial, importRoot: undefined, partialSource: true }])
  assert.deepEqual(await discoverVideos([after], {}), [{ path: after, importRoot: undefined, partialSource: true }])
  assert.deepEqual(await discoverVideos([dir], { selection: { minimumMB: 99 } }), [])
  const video = { width: 720, height: 480, duration: 3, size: 10 }
  for (const filter of [{ minimumMinutes: 5 }, { width: 9000 }, { height: 720 }, { minimumMB: 99 }]) {
    assert.equal(matchesVideo(video, { selection: filter }), false)
  }
})

test('DVD relative destination keeps the disc hierarchy outside VIDEO_TS and outside the source', async t => {
  const dir = await fixture(t)
  const collection = path.join(dir, 'collection')
  const videoTs = path.join(collection, 'subfolder', 'Test disc', 'VIDEO_TS')
  const output = path.join(dir, 'output')
  await Promise.all([fs.mkdir(videoTs, { recursive: true }), fs.mkdir(output)])
  const marker = path.join(videoTs, 'VIDEO_TS.IFO')
  const video = { path: marker, importRoot: collection, dvd: { marker } }
  const request = { selection: { destination: { keepTree: true } } }
  assert.equal(await destinationFolder(video, output, request), path.join(output, 'subfolder', 'Test disc'))
  await assert.rejects(destinationFolder(video, collection, request), /fuera del DVD/)
})

test('watch suppression is tied to the published version and revocation survives reload', async t => {
  const dir = await fixture(t)
  const clip = path.join(dir, 'clip.mkv')
  const old = path.join(dir, 'old.mkv')
  await fs.writeFile(clip, 'original output')
  const authority = await createPathAuthority(dir, dir)
  const version = await fileVersion(clip)
  await authority.rememberOutput(clip, version)
  assert.equal(authority.isCurrentOutput(clip, await fileVersion(clip)), true)
  await fs.rename(clip, old)
  await fs.writeFile(clip, 'new input')
  assert.equal(authority.isCurrentOutput(clip, await fileVersion(clip)), false)
  await authority.rememberSources([{ path: clip, sourceVersion: await fileVersion(clip) }])
  const receipt = createPreviewReceipts(dir)
  const id = '6da28a35-3039-4c1b-b936-5df16f1f89c1'
  await receipt.save(id, { source: { path: clip }, output: { path: old } }, true)
  assert.ok((await createPreviewReceipts(dir).get(id)).source)
  await authority.clearSources()
  await receipt.forgetSources()
  assert.deepEqual(await (await createPathAuthority(dir, dir)).findSources([clip]), [])
  assert.equal((await createPreviewReceipts(dir).get(id)).source, undefined)
  assert.equal((await createPreviewReceipts(dir).get(id)).output.path, old)
})

test('a real SVT-AV1 result cannot certify a substituted output', {
  skip: !process.env.FRAMEPRESS_FFMPEG,
}, async t => {
  const dir = await fixture(t)
  const input = path.join(dir, 'source.mp4')
  const output = path.join(dir, 'encoded.mkv')
  const encoded = spawnSync(process.env.FRAMEPRESS_FFMPEG, [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=445:sample_rate=48000:duration=2',
    '-c:v', 'libx264', '-threads:v', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input,
  ], { cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(encoded.status, 0, String(encoded.stderr || encoded.error))
  const { compressVideo, probeVideo } = require('../electron/ffmpeg.cjs')
  const version = await fileVersion(input)
  const video = { ...await probeVideo(input, { deferThumbnail: true }), sourceVersion: version }
  const request = {
    settings: { container: { format: 'mkv', chapters: false },
      video: { mode: 'crf', crf: 38, preset: 11, bitDepth: 8, fps: 'source', fpsMode: 'vfr',
        tune: 'auto', level: 'auto', profile: 'auto', params: 'lp=1' },
      audio: { tracks: [], fallback: 'aac' } },
    selection: { video: { range: 'all' }, audio: { mode: 'all' }, subtitles: { mode: 'none' }, destination: { template: 'encoded' } },
    runtime: { priority: 'low', logFolder: dir },
  }
  const write = fs.writeFile
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (path.dirname(file) === dir && /^encoded_.*\.log$/.test(path.basename(file))) {
      writeFileSync(output, 'other local file')
    }
    return write(file, ...args)
  })
  await assert.rejects(compressVideo(video, dir, request, {
    signal: AbortSignal.timeout(60000), onSaving() {}, onProgress() {},
  }), /La salida cambió después de la verificación/)
  assert.equal(await fileVersion(input), version)
  assert.equal(await fs.readFile(output, 'utf8'), 'other local file')
})
