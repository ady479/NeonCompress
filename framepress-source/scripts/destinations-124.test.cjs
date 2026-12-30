'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { claimRenamed, destinationFolder, publishOutput } = require('../electron/selection.cjs')
const { planDestinations, invalidPlanMessage } = require('../electron/destination-plan.cjs')
const { probeVideo, compressVideo } = require('../electron/ffmpeg.cjs')
const { directoryIdentity } = require('../electron/file-identity.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')

async function fixture(t) {
  const base = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()
  const directory = await fs.mkdtemp(path.join(base, 'neon-124-plan-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const output = path.join(directory, 'Sálida')
  const input = path.join(directory, 'input')
  await fs.mkdir(output)
  await fs.mkdir(input)
  const sources = new Map()
  const add = (id, name, sub = '') => {
    const source = { id, name, path: path.join(input, sub, name), importRoot: input }
    sources.set(id, source)
    return source
  }
  const opts = {
    getVideo: id => sources.get(id),
    folderFor: async (video, request) => request.selection.destination.sourceFolder
      ? path.dirname(video.path) : request.folder,
    protectedPaths: () => [...sources.values()].map(s => s.path),
    resolveConflict: () => assert.fail('Unexpected overwrite request'),
  }
  const plan = (requests, overrides = {}) => planDestinations(requests, { ...opts, ...overrides })
  const job = (video, sequence, template = '{source}', mode = 'rename') => {
    const settings = createAv1Settings()
    Object.assign(settings.video, { preset: 11, crf: 36, bitDepth: 8, params: 'lp=1' })
    settings.container.format = 'mkv'
    return {
      videoId: video.id, folder: output, sequence, batchSize: 2, profileName: '甲', settings,
      selection: { destination: { template, batch: mode, single: mode }, audio: { mode: 'none' },
        subtitles: { mode: 'none' }, video: { range: 'all' } },
      runtime: { priority: 'low' },
    }
  }
  return { input, output, add, opts, plan, job }
}

const names = p => p.summary.rows.map(row => path.basename(row.path))
const reserve = (p, r) => p.entry({ ...r, destinationPlanId: p.summary.id })

test('preflight normalizes names before allocation and reserves unique preferred suffixes', async t => {
  const { output, add, plan, job } = await fixture(t)
  const a = job(add('a', 'Vídeo? [1].mov'), 1)
  const b = job(add('b', 'Vídeo* [1].avi'), 2)
  const c = job(add('c', 'Vídeo_ [1]_2.mov'), 3)
  const d = job(add('d', 'Vídeo_ [1].mov'), 4)
  d.settings.container.format = 'mp4'
  const first = await plan([a, b, c, d])
  assert.deepEqual(names(first), ['Vídeo_ [1].mkv', 'Vídeo_ [1]_3.mkv', 'Vídeo_ [1]_2.mkv', 'Vídeo_ [1].mp4'])
  assert.deepEqual(first.summary.rows.map(x => x.reason), [null, 'queue', null, null])
  assert.deepEqual(await fs.readdir(output), [])
  assert.deepEqual(names(await plan([a, b, c, d])), names(first))
  if (process.platform === 'win32') {
    const mixed = await plan([job(add('e', 'VIDEO.avi'), 1), job(add('f', 'video.mp4'), 2)])
    assert.deepEqual(names(mixed), ['VIDEO.mkv', 'video_2.mkv'])
  }
})

test('preflight keeps relative trees separate and protects the directories needed by other jobs', async t => {
  const { add, plan, job, output } = await fixture(t)
  const a = job(add('a', 'episodio.mov', 'Álbum.mkv'), 1)
  const b = job(add('b', 'episodio.mov', 'otro'), 2)
  const c = job(add('c', 'Álbum.avi'), 3)
  a.selection.destination.keepTree = b.selection.destination.keepTree = true
  const p = await plan([c, a, b])
  assert.deepEqual(p.summary.rows.map(x => path.relative(output, x.path)),
    ['Álbum_2.mkv', path.join('Álbum.mkv', 'episodio.mkv'), path.join('otro', 'episodio.mkv')])
  assert.deepEqual(await fs.readdir(output), [])
  await fs.writeFile(path.join(output, 'otro'), 'obstacle')
  await assert.rejects(plan([a, b]), /carpeta segura/)
})

test('preflight never grants overwrite of another job, loaded source or hard link', async t => {
  const { add, job, plan, input, output } = await fixture(t)
  const unselected = add('keep', 'origen.mkv')
  await fs.writeFile(unselected.path, 'original')
  const a = job(add('a', 'vídeo.mov'), 1, 'origen', 'overwrite')
  a.selection.destination.sourceFolder = true
  const b = job(add('b', 'parte.mov'), 2, 'origen', 'overwrite')
  b.selection.destination.sourceFolder = true
  const c = job(add('c', 'parte2.avi'), 3, 'copia', 'overwrite')
  await fs.link(unselected.path, path.join(output, 'copia.mkv'))
  const d = job(add('d', 'otro.avi'), 4, 'doble', 'overwrite')
  const e = job(add('e', 'otro2.avi'), 5, 'doble', 'overwrite')
  const p = await plan([a, b, c, d, e])
  assert.deepEqual(names(p), ['origen_2.mkv', 'origen_3.mkv', 'copia_2.mkv', 'doble.mkv', 'doble_2.mkv'])
  assert.equal(p.summary.rows[0].reason, 'source')
  assert.equal(p.summary.rows[4].reason, 'queue')
  assert.equal(path.dirname(p.summary.rows[0].path), input)
  assert.equal(await fs.readFile(unselected.path, 'utf8'), 'original')
})

test('preflight applies disk and batch skip, and keeps prior overwrite approval bound to the exact file', async t => {
  const { output, add, job, plan } = await fixture(t)
  const a = job(add('a', 'a.mov'), 1, 'ocupado', 'skip')
  const b = job(add('b', 'b.mov'), 2, 'ocupado', 'skip')
  const file = path.join(output, 'ocupado.mkv')
  await fs.writeFile(file, 'original')
  const p = await plan([a, b])
  assert.deepEqual(p.summary.rows.map(x => x.action), ['skip', 'skip'])
  a.batchSize = 1
  a.selection.destination.single = 'ask'
  for (const action of ['skip', 'rename', 'overwrite']) {
    let calls = 0
    const asked = await plan([a], { resolveConflict: detail => {
      assert.deepEqual(detail, { path: file, mode: 'ask' })
      calls++
      return action
    } })
    assert.equal(calls, 1)
    assert.equal(asked.summary.rows[0].action, action)
    if (action !== 'overwrite') continue
    const reservation = reserve(asked, a)
    assert.equal((await reservation.approvedOverwrite()).action, 'overwrite')
    await fs.rename(file, file + '.old')
    await fs.writeFile(file, 'sustituto')
    assert.equal((await reservation.approvedOverwrite()).action, 'rename')
    assert.equal(await fs.readFile(file, 'utf8'), 'sustituto')
  }
})

test('a late disk conflict cannot take a reserved sibling path, even if it is still empty', async t => {
  const { output, add, job, plan } = await fixture(t)
  const a = job(add('a', 'a.mov'), 1, 'salida')
  const b = job(add('b', 'b.mov'), 2, 'salida')
  const p = await plan([a, b])
  const r = reserve(p, a)
  const stage = path.join(output, 'stage')
  await fs.writeFile(stage, 'temporary')
  await fs.writeFile(r.file, 'newcomer')
  const published = await publishOutput(stage, r.file, 'rename', { action: 'create' }, [], null, null, null, {
    renameBase: r.preferred, reservedByOther: r.reservedByOther,
    prepare() {}, check() {}, commit() {},
  })
  assert.equal(published, path.join(output, 'salida_3.mkv'))
  assert.equal(await fs.readFile(r.file, 'utf8'), 'newcomer')
  await assert.rejects(fs.stat(reserve(p, b).file), { code: 'ENOENT' })
})

test('stale reservation IDs, duplicate source IDs, changed sequence and replaced folders are rejected', async t => {
  const { add, job, output, plan } = await fixture(t)
  const video = add('a', 'clip.mov', 'grupo')
  const a = job(video, 2, '{profile}_{index}')
  a.selection.destination.keepTree = true
  const group = await destinationFolder(video, output, a)
  const p = await plan([a])
  assert.equal(names(p)[0], '甲_2.mkv')
  assert.throws(() => p.entry({ ...a, destinationPlanId: 'stale' }), { message: invalidPlanMessage })
  await assert.rejects(plan([a, a]), /no es válido/)
  const r = reserve(p, a)
  const root = await directoryIdentity(output)
  assert.throws(() => r.check(video, { ...a, sequence: 3 }, r.preferred, root), { message: invalidPlanMessage })
  await fs.rename(group, group + '.prev')
  await fs.mkdir(group)
  const changed = await directoryIdentity(group)
  assert.throws(() => r.check(video, a, r.preferred, root, changed), { message: invalidPlanMessage })
})

test('a retained partial file cannot take the planned final name of a sibling', async t => {
  const { output, add, job, plan } = await fixture(t)
  const a = job(add('a', 'primero.mov'), 1, 'salida')
  const b = job(add('b', 'segundo.mov'), 2, 'salida.part')
  const p = await plan([a, b])
  const partial = path.join(output, 'salida.part.mkv')
  assert.equal(partial, reserve(p, b).file)
  const stage = path.join(output, 'stage')
  await fs.writeFile(stage, 'incomplete')
  const saved = await claimRenamed(stage, partial, undefined, 0, undefined, reserve(p, a).reservedByOther)
  assert.equal(saved, path.join(output, 'salida.part_2.mkv'))
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' })
})

test('one thousand colliding titles get distinct names before any filesystem publication', async t => {
  const { output, add, job, plan } = await fixture(t)
  const requests = Array.from({ length: 1000 }, (_, i) => ({
    ...job(add(String(i), 'capítulo-' + i + '.mov'), i + 1, 'serie'), batchSize: 1000,
  }))
  const p = await plan(requests)
  assert.equal(new Set(names(p)).size, requests.length)
  assert.equal(names(p).at(-1), 'serie_1000.mkv')
  assert.equal(p.summary.rows.filter(x => x.reason === 'queue').length, 999)
  assert.deepEqual(await fs.readdir(output), [])
})

test('two actual AV1 outputs retain their allocated names in reverse execution order, and skip starts no encoder', async t => {
  const { add, output, plan, job, opts } = await fixture(t)
  const sources = [add('a', 'a.mkv'), add('b', 'b.mkv'), add('c', 'c.mkv')]
  for (const [i, source] of sources.entries()) {
    const width = 128 + 16 * i
    execFileSync(process.env.FRAMEPRESS_FFMPEG || 'ffmpeg', ['-nostdin', '-n', '-v', 'error',
      '-f', 'lavfi', '-i', `testsrc2=s=${width}x96:r=12:d=1`, '-threads', '1', '-c:v', 'ffv1', source.path],
    { timeout: 30000, windowsHide: true })
    Object.assign(source, await probeVideo(source.path, { deferThumbnail: true }), { id: source.id })
  }
  const requests = sources.map((v, i) => job(v, i + 1, 'salida', i === 2 ? 'skip' : 'rename'))
  const p = await plan(requests)
  assert.deepEqual(p.summary.rows.map(x => x.action), ['create', 'rename', 'skip'])
  for (const index of [2, 1, 0]) {
    const request = requests[index]
    const result = await compressVideo(sources[index], output, request, {
      signal: new AbortController().signal, protectedPaths: opts.protectedPaths, destinationPlan: reserve(p, request),
      onProgress() {}, onSaving() {}, resolveConflict: opts.resolveConflict,
    })
    if (index === 2) {
      assert.equal(result.skipped, true)
      assert.deepEqual(await fs.readdir(output), [])
    } else {
      assert.equal(result.path, p.summary.rows[index].path)
      assert.equal(result.verification.width, 128 + 16 * index)
      assert.equal(result.verification.verified, true)
    }
  }
  for (const source of sources) assert.ok((await fs.stat(source.path)).size > 0)
})
