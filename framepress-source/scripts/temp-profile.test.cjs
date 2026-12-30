const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { discoverVideos } = require('../electron/selection.cjs')
const { setDesktopIdentity } = require('../electron/runtime.cjs')

test('a folder import ignores this version’s and previous versions’ in-progress videos', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'NeonCompress-scan-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const name of ['.NeonCompress-AB12', '.framepress-A981', 'completed']) {
    const folder = path.join(root, name)
    await fs.mkdir(folder)
    await fs.writeFile(path.join(folder, 'video.mkv'), 'fixture')
  }
  assert.deepEqual((await discoverVideos([root])).map(x => path.relative(root, x.path)), [path.join('completed','video.mkv')])
})

test('new profiles use the current name while existing queues keep their profile location', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'NeonCompress-profile-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  for (const legacy of [true, false]) {
    const root = path.join(temp, legacy ? 'existing' : 'fresh')
    const paths = {appData: root, userData: path.join(root, 'NeonCompress'), sessionData: path.join(root, 'NeonCompress')}
    if (legacy) await fs.mkdir(path.join(root, 'Framepress'), { recursive:true })
    setDesktopIdentity({
      getName: () => 'NeonCompress', setName() {},
      getPath: key => paths[key], setPath: (key, value) => { paths[key] = value },
    })
    assert.equal(paths.userData, path.join(root, legacy ? 'Framepress' : 'NeonCompress'))
    assert.equal(paths.sessionData, paths.userData)
  }
})
