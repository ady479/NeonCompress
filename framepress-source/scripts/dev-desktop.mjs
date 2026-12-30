import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const project = fileURLToPath(new URL('../', import.meta.url))
const host = '127.0.0.1'
const children = []
const shutdown = new AbortController()

function launch(command, args, extraEnvironment = {}) {
  const child = spawn(command, args, {
    cwd: project,
    env: { ...process.env, ...extraEnvironment },
    stdio: 'inherit',
  })
  children.push(child)
  const closed = new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (code) => resolveExit(code ?? 1))
  })
  return closed
}

function stopChildren() {
  shutdown.abort()
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

async function findPort() {
  const server = createServer()
  return new Promise((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, host, () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

async function waitForNuxt(url) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(1_000)])
    const response = await fetch(url, { signal }).catch(() => null)
    if (response?.ok) {
      await response.body?.cancel()
      return
    }
    await response?.body?.cancel()
    await setTimeout(250, undefined, { signal: shutdown.signal })
  }
  throw new Error('Nuxt no respondió después de 60 segundos.')
}

process.once('SIGINT', () => { process.exitCode = 130; stopChildren() })
process.once('SIGTERM', () => { process.exitCode = 143; stopChildren() })

try {
  const nuxtManifestPath = require.resolve('nuxt/package.json')
  const nuxtManifest = JSON.parse(await readFile(nuxtManifestPath, 'utf8'))
  const nuxtBin = resolve(dirname(nuxtManifestPath), nuxtManifest.bin.nuxt)
  const port = await findPort()
  const url = `http://${host}:${port}`
  const nuxtExit = launch(process.execPath, [
    nuxtBin, 'dev', '--host', host, '--port', String(port),
    '--strictPort', '--no-takeover', '--no-fork', '--no-tui',
  ])

  await Promise.race([
    waitForNuxt(url),
    nuxtExit.then((code) => { throw new Error(`Nuxt se cerró con el código ${code}.`) }),
  ])

  const electronExit = launch(require('electron'), ['.'], { FRAMEPRESS_DEV_URL: url })
  const exitCode = await Promise.race([electronExit, nuxtExit])
  if (!shutdown.signal.aborted) process.exitCode = exitCode
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message)
    process.exitCode = 1
  }
} finally {
  stopChildren()
}
