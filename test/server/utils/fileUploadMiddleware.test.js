const { expect } = require('chai')
const express = require('express')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const { fileUploadParser, requireUploadPermission, sweepUploadTempFiles } = require('../../../server/utils/fileUploadMiddleware')

function listTmpFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => name.startsWith('tmp-'))
}

function sendMultipart(port, urlPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const boundary = '----AbsUploadTestBoundary'
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="f"; filename="probe.txt"',
      'Content-Type: text/plain',
      '',
      'probe',
      `--${boundary}--`,
      ''
    ].join('\r\n')

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': Buffer.byteLength(payload),
          ...extraHeaders
        }
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function listen(app) {
  const server = http.createServer(app)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port })
    })
  })
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('fileUploadMiddleware', () => {
  let metadataDir
  let tmpDir
  let previousMetadataPath

  beforeEach(() => {
    previousMetadataPath = global.MetadataPath
    metadataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-upload-meta-'))
    tmpDir = path.join(metadataDir, 'tmp')
    global.MetadataPath = metadataDir
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
  })

  afterEach(() => {
    sinon.restore()
    global.MetadataPath = previousMetadataPath
    fs.rmSync(metadataDir, { recursive: true, force: true })
  })

  describe('requireUploadPermission', () => {
    it('returns 403 when the user cannot upload', () => {
      const req = { user: { canUpload: false, username: 'guest' } }
      const res = { sendStatus: sinon.stub() }
      const next = sinon.stub()

      requireUploadPermission(req, res, next)

      expect(res.sendStatus.calledOnceWithExactly(403)).to.equal(true)
      expect(next.called).to.equal(false)
    })

    it('calls next when the user can upload', () => {
      const req = { user: { canUpload: true, username: 'uploader' } }
      const res = { sendStatus: sinon.stub() }
      const next = sinon.stub()

      requireUploadPermission(req, res, next)

      expect(next.calledOnce).to.equal(true)
      expect(res.sendStatus.called).to.equal(false)
    })
  })

  describe('sweepUploadTempFiles', () => {
    it('removes leftover tmp-* files and leaves other names', async () => {
      fs.mkdirSync(tmpDir, { recursive: true })
      fs.writeFileSync(path.join(tmpDir, 'tmp-1-123'), 'stale')
      fs.writeFileSync(path.join(tmpDir, 'tmp-2-456'), 'stale')
      fs.writeFileSync(path.join(tmpDir, 'comic-extract-keep'), 'keep')
      fs.mkdirSync(path.join(tmpDir, 'tmp-not-a-file'))

      await sweepUploadTempFiles()

      expect(fs.existsSync(path.join(tmpDir, 'tmp-1-123'))).to.equal(false)
      expect(fs.existsSync(path.join(tmpDir, 'tmp-2-456'))).to.equal(false)
      expect(fs.existsSync(path.join(tmpDir, 'comic-extract-keep'))).to.equal(true)
      expect(fs.existsSync(path.join(tmpDir, 'tmp-not-a-file'))).to.equal(true)
    })

    it('returns when the temp directory does not exist', async () => {
      await sweepUploadTempFiles()
      expect(fs.existsSync(tmpDir)).to.equal(false)
    })
  })

  describe('upload parser mounting', () => {
    it('does not write tmp-* files for a route without the parser', async () => {
      const app = express()
      app.use((req, res) => res.sendStatus(404))
      const { server, port } = await listen(app)

      try {
        const status = await sendMultipart(port, '/not-a-route')
        expect(status).to.equal(404)
        expect(listTmpFiles(tmpDir)).to.deep.equal([])
      } finally {
        await closeServer(server)
      }
    })

    it('does not write tmp-* files when permission is rejected before parsing', async () => {
      const app = express()
      app.use((req, res, next) => {
        req.user = { canUpload: false, username: 'guest' }
        next()
      })
      app.post('/upload', requireUploadPermission, fileUploadParser, (req, res) => {
        res.sendStatus(200)
      })
      const { server, port } = await listen(app)

      try {
        const status = await sendMultipart(port, '/upload')
        expect(status).to.equal(403)
        expect(listTmpFiles(tmpDir)).to.deep.equal([])
      } finally {
        await closeServer(server)
      }
    })

    it('removes the temp file when the handler rejects without moving it', async () => {
      const app = express()
      app.use((req, res, next) => {
        req.user = { canUpload: true, username: 'uploader' }
        next()
      })
      app.post('/upload', requireUploadPermission, fileUploadParser, (req, res) => {
        res.status(400).send('Invalid request no file or url')
      })
      const { server, port } = await listen(app)

      try {
        const status = await sendMultipart(port, '/upload')
        expect(status).to.equal(400)
        await waitFor(() => listTmpFiles(tmpDir).length === 0)
      } finally {
        await closeServer(server)
      }
    })

    it('keeps a moved file and leaves no tmp-* leftover', async () => {
      const dest = path.join(metadataDir, 'moved.txt')
      const app = express()
      app.use((req, res, next) => {
        req.user = { canUpload: true, username: 'uploader' }
        next()
      })
      app.post('/upload', requireUploadPermission, fileUploadParser, async (req, res) => {
        await req.files.f.mv(dest)
        res.sendStatus(200)
      })
      const { server, port } = await listen(app)

      try {
        const status = await sendMultipart(port, '/upload')
        expect(status).to.equal(200)
        expect(fs.readFileSync(dest, 'utf8')).to.equal('probe')
        await waitFor(() => listTmpFiles(tmpDir).length === 0)
      } finally {
        await closeServer(server)
      }
    })
  })
})

// ---- fork-only behaviour on top of upstream's parser ----
const fsp = require('fs/promises')
const { createFileUploadParser, getMaxUploadFileSize, DEFAULT_MAX_UPLOAD_FILE_SIZE } = require('../../../server/utils/fileUploadMiddleware')
const Path = path

const BOUNDARY = '----abstestboundary'

function multipartBody(fieldName, filename, content) {
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
  ])
}

function post(server, path, body) {
  return new Promise((resolve, reject) => {
    const { port } = server.address()
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': body.length }
      },
      (res) => {
        let data = ''
        res.on('data', (d) => (data += d))
        res.on('end', () => resolve({ status: res.statusCode, body: data }))
      }
    )
    // The server may close the connection early (size limit) - that is expected
    req.on('error', (err) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve({ status: 'reset' }) : reject(err)))
    req.end(body)
  })
}

async function waitForEmptyDir(dir, timeoutMs = 2000) {
  const start = Date.now()
  let files = []
  while (Date.now() - start < timeoutMs) {
    files = await fsp.readdir(dir).catch(() => [])
    if (!files.length) return files
    await new Promise((r) => setTimeout(r, 20))
  }
  return files
}

describe('fileUploadMiddleware (fork: size limit, disconnect during move, route mounting)', () => {
  let tmpRoot, tempDir, destDir, server

  beforeEach(async () => {
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'info')
    tmpRoot = await fsp.mkdtemp(Path.join(os.tmpdir(), 'abs-upload-test-'))
    tempDir = Path.join(tmpRoot, 'tmp')
    destDir = Path.join(tmpRoot, 'dest')
    await fsp.mkdir(tempDir)
    await fsp.mkdir(destDir)
  })

  afterEach(async () => {
    sinon.restore()
    if (server) await new Promise((r) => server.close(r))
    server = null
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  })

  async function startApp(user, handler, maxFileSize = 1024) {
    const app = express()
    const upload = createFileUploadParser({ tempFileDir: tempDir, maxFileSize })
    app.post(
      '/upload',
      (req, res, next) => {
        req.user = user
        next()
      },
      requireUploadPermission,
      upload,
      handler
    )
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
  }

  it('rejects users without upload permission before writing anything to disk', async () => {
    const handler = sinon.spy((req, res) => res.sendStatus(200))
    await startApp({ username: 'guest', canUpload: false }, handler)
    const res = await post(server, '/upload', multipartBody('file', 'a.mp3', 'x'.repeat(500)))
    expect(res.status).to.equal(403)
    expect(handler.called).to.be.false
    expect(await fsp.readdir(tempDir)).to.deep.equal([])
  })

  it('aborts uploads over the size limit with 413 and removes the temp file', async () => {
    const handler = sinon.spy((req, res) => res.sendStatus(200))
    await startApp({ username: 'u', canUpload: true }, handler, 1024)
    const res = await post(server, '/upload', multipartBody('file', 'big.mp3', Buffer.alloc(256 * 1024, 1)))
    expect(res.status === 413 || res.status === 'reset').to.be.true
    expect(handler.called).to.be.false
    expect(await waitForEmptyDir(tempDir)).to.deep.equal([])
  })

  it('removes temp files the handler did not move', async () => {
    await startApp({ username: 'u', canUpload: true }, (req, res) => {
      expect(req.files.file.tempFilePath.startsWith(tempDir)).to.be.true
      res.status(400).send('Invalid request body')
    })
    const res = await post(server, '/upload', multipartBody('file', 'a.mp3', 'hello'))
    expect(res.status).to.equal(400)
    expect(await waitForEmptyDir(tempDir)).to.deep.equal([])
  })

  it('keeps files the handler moved', async () => {
    await startApp({ username: 'u', canUpload: true }, async (req, res) => {
      await req.files.file.mv(Path.join(destDir, 'a.mp3'))
      res.sendStatus(200)
    })
    const res = await post(server, '/upload', multipartBody('file', 'a.mp3', 'hello'))
    expect(res.status).to.equal(200)
    expect(await fsp.readFile(Path.join(destDir, 'a.mp3'), 'utf8')).to.equal('hello')
    expect(await waitForEmptyDir(tempDir)).to.deep.equal([])
  })

  it('does not delete temp files while the handler is still moving them after a client disconnect', async () => {
    let clientGone
    const clientGonePromise = new Promise((r) => (clientGone = r))
    let handlerDone
    const handlerDonePromise = new Promise((r) => (handlerDone = r))
    await startApp({ username: 'u', canUpload: true }, async (req, res) => {
      res.once('close', () => clientGone())
      // Simulate a slow move of earlier files: the client/proxy gives up meanwhile
      await clientGonePromise
      await new Promise((r) => setTimeout(r, 50))
      const tempFilePath = req.files.file.tempFilePath
      const stillThere = await fsp
        .access(tempFilePath)
        .then(() => true)
        .catch(() => false)
      await req.files.file.mv(Path.join(destDir, 'a.mp3')).catch(() => {})
      res.sendStatus(200)
      handlerDone(stillThere)
    })

    const body = multipartBody('file', 'a.mp3', 'hello')
    const { port } = server.address()
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/upload',
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': body.length }
    })
    req.on('error', () => {})
    req.end(body)
    // Disconnect once the body is sent, while the handler is still waiting
    setTimeout(() => req.destroy(), 100)

    expect(await handlerDonePromise).to.be.true
    expect(await fsp.readFile(Path.join(destDir, 'a.mp3'), 'utf8')).to.equal('hello')
    expect(await waitForEmptyDir(tempDir)).to.deep.equal([])
  })

  it('removes unmoved temp files once the handler responds after a client disconnect', async () => {
    let clientGone
    const clientGonePromise = new Promise((r) => (clientGone = r))
    let handlerDone
    const handlerDonePromise = new Promise((r) => (handlerDone = r))
    await startApp({ username: 'u', canUpload: true }, async (req, res) => {
      res.once('close', () => clientGone())
      await clientGonePromise
      res.status(400).send('Invalid request body')
      handlerDone()
    })

    const body = multipartBody('file', 'a.mp3', 'hello')
    const { port } = server.address()
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/upload',
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': body.length }
    })
    req.on('error', () => {})
    req.end(body)
    setTimeout(() => req.destroy(), 100)

    await handlerDonePromise
    expect(await waitForEmptyDir(tempDir)).to.deep.equal([])
  })

  it('is only mounted on the upload routes, after their permission middleware', () => {
    const ApiRouter = require('../../../server/routers/ApiRouter')
    const apiRouter = new ApiRouter({ auth: { authRateLimiter: (req, res, next) => next(), passwordChangeRateLimiter: (req, res, next) => next() }, apiCacheManager: { middleware: (req, res, next) => next() } })
    const routesWithUpload = []
    for (const layer of apiRouter.router._router.stack) {
      if (!layer.route) continue
      // Route handlers are wrapped so async errors reach the error handler (see asyncRouteHandler)
      const handles = layer.route.stack.map((l) => l.handle.original || l.handle)
      const idx = handles.indexOf(fileUploadParser)
      if (idx === -1) continue
      expect(idx, `${layer.route.path} must check permissions before parsing`).to.be.greaterThan(0)
      routesWithUpload.push(`${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`)
    }
    expect(routesWithUpload.sort()).to.deep.equal(['POST /backups/upload', 'POST /items/:id/cover', 'POST /upload'])
  })

  it('parses MAX_UPLOAD_FILE_SIZE', () => {
    expect(getMaxUploadFileSize(undefined)).to.equal(DEFAULT_MAX_UPLOAD_FILE_SIZE)
    expect(getMaxUploadFileSize('0')).to.equal(Infinity)
    expect(getMaxUploadFileSize('1048576')).to.equal(1048576)
    expect(getMaxUploadFileSize('abc')).to.equal(DEFAULT_MAX_UPLOAD_FILE_SIZE)
  })
})
