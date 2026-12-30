const fs = require('node:fs/promises')
const net = require('node:net')
const path = require('node:path')
const { randomUUID, randomBytes } = require('node:crypto')

async function createLocalControl(directory, execute) {
  const marker = path.join(directory, 'local-session.txt')
  const id = randomUUID()
  const token = randomBytes(32).toString('hex')
  const sockets = new Set()
  let busy = false
  let stopped = false
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.setEncoding('utf8')
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    socket.setTimeout(90000, () => socket.destroy())
    let buffer = ''
    socket.on('data', async data => {
      buffer += data
      if (buffer.length > 32500 || stopped) return socket.destroy()
      const lines = buffer.split('\n')
      if (lines.length < 4) return
      socket.removeAllListeners('data')
      const [key, command, file] = lines
      const input = ['add', 'analyze', 'dry-run'].includes(command)
      if (key !== token || lines.length !== 4 || lines[3] ||
          (input ? !path.isAbsolute(file) || /[\u0000-\u001f]/.test(file) ||
            process.platform === 'win32' && (!/^[a-z]:\\/i.test(file) || file.slice(2).includes(':'))
            : file || !['status','pause','resume'].includes(command))) return socket.destroy()
      const reply = result => { if (!socket.destroyed) socket.end(JSON.stringify(result) + '\n') }
      if (busy && input) return reply({ ok: false, error: 'BUSY' })
      if (input) busy = true
      try {
        const result = await execute(command, file)
        reply({ ok: true, result })
      } catch (error) { reply({ ok: false, error: error.message }) }
      finally { if (input) busy = false }
    })
  })
  server.maxConnections = 8
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen('\\\\.\\pipe\\NeonCompress-' + id, resolve)
  })
  try {
    await fs.rm(marker, { force: true })
    await fs.writeFile(marker, id + ' ' + token, { flag: 'wx', mode: 0o600 })
  } catch (error) { server.close(); throw error }
  return () => {
    stopped = true
    server.close()
    for (const socket of sockets) socket.destroy()
    return fs.unlink(marker).catch(() => {})
  }
}
module.exports = { createLocalControl }
