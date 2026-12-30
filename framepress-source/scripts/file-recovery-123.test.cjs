const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { directoryIdentity, fileIdentity, fileVersion, sealFile, samePublishedFile } = require('../electron/file-identity.cjs')
const { createPathAuthority } = require('../electron/runtime.cjs')
const { createRecovery, discVersion } = require('../electron/recovery.cjs')
const { claimVerified, filenameFor } = require('../electron/selection.cjs')

const root = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(root, 'neoncompress-123-files-'))
  t.after(() => fs.rm(dir, { force: true, recursive: true }))
  return dir
}

test('a replaced granted folder must be explicitly reapproved, including after relaunch', async t => {
  const dir = await fixture(t)
  const approved = path.join(dir, 'approved')
  await fs.mkdir(approved)
  const profile = path.join(dir, 'profile')
  const authority = await createPathAuthority(profile, path.join(dir, 'default'))
  for (const kind of ['output', 'watch', 'previews', 'logs']) await authority.grantFolder(kind, approved)
  assert.equal(await authority.restoreFolder('output', approved), approved)
  await fs.rename(approved, path.join(dir, 'old-approved'))
  await fs.mkdir(approved)
  const opened = await createPathAuthority(profile, path.join(dir, 'default'))
  for (const kind of ['output', 'watch', 'previews', 'logs']) assert.equal(await opened.restoreFolder(kind, approved), null)
  await opened.grantFolder('output', approved)
  assert.equal(await opened.restoreFolder('output', approved), approved)
  assert.equal(await opened.restoreFolder('watch', approved), null)
})

test('the default Videos directory cannot switch to another directory or junction after binding', async t => {
  const dir = await fixture(t)
  const defaultFolder = path.join(dir, 'videos')
  const target = path.join(dir, 'different')
  const profile = path.join(dir, 'profile')
  await Promise.all([fs.mkdir(defaultFolder), fs.mkdir(target)])
  const authority = await createPathAuthority(profile, defaultFolder)
  assert.equal(await authority.restoreFolder('output', defaultFolder), defaultFolder)
  await fs.rename(defaultFolder, path.join(dir, 'original-videos'))
  try { await fs.symlink(target, defaultFolder, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if (error.code === 'EPERM') return t.skip('The test process cannot create junctions or symlinks')
    throw error
  }
  assert.equal(await fs.realpath(defaultFolder), target)
  assert.equal(await authority.restoreFolder('output', defaultFolder, { create: true }), null)
  const opened = await createPathAuthority(profile, defaultFolder)
  assert.equal(await opened.restoreFolder('output', defaultFolder, { create: true }), null)
  const explicit = await opened.grantFolder('output', defaultFolder)
  assert.equal(explicit, target)
  assert.equal(await opened.restoreFolder('output', defaultFolder), target)
})

test('a missing default folder can be created once on an unchanged anchor', async t => {
  const dir = await fixture(t)
  const expected = path.join(dir, 'new', 'child', 'videos')
  const profile = path.join(dir, 'profile')
  const authority = await createPathAuthority(profile, expected)
  assert.equal(await authority.restoreFolder('output', expected), null)
  assert.deepEqual(await Promise.all([
    authority.restoreFolder('output', expected, { create: true }),
    authority.restoreFolder('output', expected, { create: true }),
  ]), [expected, expected])
  const other = path.join(dir, 'other')
  const otherProfile = path.join(dir, 'other-profile')
  const fresh = await createPathAuthority(otherProfile, other)
  await fs.mkdir(other)
  assert.equal(await fresh.restoreFolder('output', other, { create: true }), null)
})

test('older canonical path grants migrate to a stable version when first restored', async t => {
  const dir = await fixture(t)
  const profile = path.join(dir, 'profile')
  const before = path.join(dir, 'selected')
  await Promise.all([fs.mkdir(profile), fs.mkdir(before)])
  const file = path.join(profile, 'workflow-paths.json')
  await fs.writeFile(file, JSON.stringify({ folders: { output: [before] } }))
  const defaultFolder = path.join(dir, 'videos')
  const authority = await createPathAuthority(profile, defaultFolder)
  assert.equal(await authority.restoreFolder('output', before), before)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).folders.output[0].version, (await directoryIdentity(before)).version)
  await fs.rename(before, path.join(dir, 'removed-selected'))
  await fs.mkdir(before)
  assert.equal(await (await createPathAuthority(profile, defaultFolder)).restoreFolder('output', before), null)
})

test('a long Unicode profile and an astral-character output name stay within filesystem limits', async t => {
  const dir = await fixture(t)
  const profile = path.join(dir, ...['á', 'β', 'ç'].map(letter => letter.repeat(72)))
  const out = path.join(dir, 'output')
  await Promise.all([fs.mkdir(profile, { recursive: true }), fs.mkdir(out)])
  const authority = await createPathAuthority(profile, out)
  assert.equal(await authority.grantFolder('output', out), out)
  assert.equal(await authority.restoreFolder('output', out), out)
  const video = { name: 'input.mkv' }
  const candidate = filenameFor(video, { destination: { template: '😀'.repeat(150) }, format: 'mkv' })
  assert.match(candidate, /^(?:😀)+\.mkv$/u)
  assert.ok(candidate.length < 246)
  await fs.writeFile(path.join(out, candidate), 'synthetic published bytes')
  assert.equal(await fs.readFile(path.join(out, candidate), 'utf8'), 'synthetic published bytes')
  assert.equal(filenameFor(video, { destination: { template: 'COM¹' }, format: 'mkv' }), '_COM¹.mkv')
})

async function stateFixture(t) {
  const dir = await fixture(t)
  const output = path.join(dir, 'out')
  const profile = path.join(dir, 'profile')
  await fs.mkdir(output)
  const knownFiles = new Map()
  const authority = await createPathAuthority(profile, output)
  await authority.grantFolder('output', output)
  const options = { settings: { video: {} }, folder: output, selection: { automation: {}, destination: {} },
    batchSize: 1, lastAudioIndices: [], lastSubtitleIndices: [], runtime: {} }
  const source = async id => {
    const target = path.join(dir, id + '.mkv')
    await fs.writeFile(target, 'input ' + id)
    const video = { path: target, sourceVersion: await fileVersion(target) }
    knownFiles.set(id, video)
    return video
  }
  return { dir, output, profile, options, authority, knownFiles, source,
    journal: (options = {}) => createRecovery(profile, { knownFiles, authority, fileVersion, ...options }) }
}

test('an incomplete publication intent is quarantined instead of authorizing a blind replay', async t => {
  const state = await stateFixture(t)
  const video = await state.source('plain')
  await state.journal().save([{ videoId: 'plain', sequence: 1 }], state.options)
  const file = path.join(state.profile, 'recovery-v1.json')
  const data = JSON.parse(await fs.readFile(file, 'utf8'))
  data.items[0].intent = { path: path.join(state.output, 'clip.mkv') }
  await fs.writeFile(file, JSON.stringify(data))
  const reopened = await state.journal().load({ tolerant: true })
  assert.equal(reopened.invalid, true)
  assert.deepEqual(reopened.items, [])
  assert.equal(data.items[0].path, video.path)
})

test('a failed quarantine marker write keeps the original invalid journal as a guard', async t => {
  const state = await stateFixture(t)
  const file = path.join(state.profile, 'recovery-v1.json')
  await fs.writeFile(file, '{')
  const rename = fs.rename
  t.mock.method(fs, 'rename', (from, to) => to === file + '.quarantine'
    ? Promise.reject(Object.assign(new Error('share blocked'), { code: 'EACCES' }))
    : rename(from, to))
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await state.journal().load({ tolerant: true })).invalid, true)
    assert.equal(await fs.readFile(file, 'utf8'), '{')
  }
})

test('failure or cancellation durably retires a job and preserves concurrent publication evidence', async t => {
  const state = await stateFixture(t)
  const a = await state.source('cancelled')
  const b = await state.source('other')
  const c = await state.source('finished-during-cancel')
  const first = state.journal()
  await first.save([{ videoId: 'cancelled', sequence: 1 }, { videoId: 'other', sequence: 2 },
    { videoId: 'finished-during-cancel', sequence: 3 }], { ...state.options, batchSize: 3 })
  await first.retire([{ videoId: 'cancelled', sequence: 1 }, { videoId: 'finished-during-cancel', sequence: 3 }])
  const stage = path.join(state.output, 'temp.mkv')
  const published = path.join(state.output, 'clip.mkv')
  await fs.writeFile(stage, 'verified synthetic result')
  await first.prepare(c, 3, published, await sealFile(stage), undefined, await directoryIdentity(state.output))
  await fs.rename(stage, published)
  const restarted = state.journal()
  const loaded = await restarted.load()
  assert.deepEqual(loaded.items.map(item => item.path), [b.path])
  assert.deepEqual(loaded.committed, [{ path: c.path }])
  assert.deepEqual(loaded.terminal, [{ path: a.path }])
  await restarted.finish(b, 2)
  assert.deepEqual((await state.journal().load()).terminal, [{ path: a.path }])
})

test('a changed DVD does not become the authorized version when the queue is saved', async t => {
  const state = await stateFixture(t)
  const marker = path.join(state.dir, 'VIDEO_TS.IFO')
  await fs.writeFile(marker, 'synthetic marker')
  const dvd = { marker, number: 1, protectedPaths: [marker] }
  const sourceVersion = await discVersion(dvd, fileVersion)
  state.knownFiles.set('disc', { path: marker, dvd, sourceVersion })
  await fs.appendFile(marker, 'synthetic alternate volume')
  await assert.rejects(state.journal().save([{ videoId: 'disc', sequence: 1 }], state.options), /origen ha cambiado/)
  assert.deepEqual(await state.authority.findSources([marker]), [])
  assert.equal(await state.journal().load(), null)
})

test('recovery cannot carry an approved overwrite into a replaced parent directory', async t => {
  const state = await stateFixture(t)
  const video = await state.source('plain')
  const leaf = path.join(state.output, 'tree')
  await fs.mkdir(leaf)
  const file = path.join(leaf, 'resolved.mkv')
  const backup = path.join(leaf, '.NeonCompress-previous-2264839a-3ced-481f-a837-1d5fea178117')
  const stage = path.join(leaf, 'temp.mkv')
  await Promise.all([fs.writeFile(file, 'approved former output'), fs.writeFile(stage, 'verified bytes')])
  const record = state.journal()
  await record.save([{ videoId: 'plain', sequence: 1 }], state.options)
  await record.prepare(video, 1, file, await sealFile(stage), { path: backup, seal: await sealFile(file) }, await directoryIdentity(leaf))
  await fs.rename(file, backup)
  const old = path.join(state.output, 'old-tree')
  await fs.rename(leaf, old)
  await fs.mkdir(leaf)
  await fs.rename(path.join(old, path.basename(backup)), backup)
  const result = await state.journal().load()
  assert.equal(result.changed, 1)
  assert.deepEqual(result.items, [])
  assert.equal(await fileIdentity(file), null)
  assert.equal(await fs.readFile(backup, 'utf8'), 'approved former output')
})

test('Windows commits the exact locked and sealed file without overwriting an existing name', {
  skip: process.platform !== 'win32',
}, async t => {
  const dir = await fixture(t)
  const stage = path.join(dir, 'stage.mkv')
  const collision = path.join(dir, 'occupied.mkv')
  const outcome = path.join(dir, 'revisión 😀.mkv')
  await Promise.all([fs.writeFile(stage, 'verified bytes'), fs.writeFile(collision, 'existing destination')])
  const approved = await sealFile(stage)
  const checkLock = async () => {
    await assert.rejects(fs.writeFile(stage, 'different bytes'), error => ['EBUSY', 'EPERM', 'EACCES'].includes(error.code))
    await assert.rejects(fs.rename(stage, path.join(dir, 'alternate.mkv')), error => ['EBUSY', 'EPERM', 'EACCES'].includes(error.code))
    assert.equal((await fileIdentity(stage)).version, approved.version)
  }
  await assert.rejects(claimVerified(stage, collision, checkLock), { code: 'EEXIST' })
  assert.equal(await fs.readFile(collision, 'utf8'), 'existing destination')
  await claimVerified(stage, outcome, checkLock)
  assert.equal(await fileIdentity(stage), null)
  assert.ok(samePublishedFile(approved, await sealFile(outcome)))
})
