const Path = require('path')
const fs = require('../libs/fsExtra')
const fileUpload = require('../libs/expressFileupload')
const Logger = require('../Logger')

/** Default per-file upload size limit (10 GiB). Override with env MAX_UPLOAD_FILE_SIZE (bytes, "0" = unlimited) */
const DEFAULT_MAX_UPLOAD_FILE_SIZE = 10 * 1024 * 1024 * 1024
module.exports.DEFAULT_MAX_UPLOAD_FILE_SIZE = DEFAULT_MAX_UPLOAD_FILE_SIZE

/**
 * @param {string} [value] defaults to process.env.MAX_UPLOAD_FILE_SIZE
 * @returns {number} bytes, Infinity when unlimited
 */
function getMaxUploadFileSize(value = process.env.MAX_UPLOAD_FILE_SIZE) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_MAX_UPLOAD_FILE_SIZE
  const parsed = Number(String(value).trim())
  if (!Number.isFinite(parsed) || parsed < 0) {
    Logger.warn(`[FileUpload] Invalid MAX_UPLOAD_FILE_SIZE "${value}", using default ${DEFAULT_MAX_UPLOAD_FILE_SIZE}`)
    return DEFAULT_MAX_UPLOAD_FILE_SIZE
  }
  if (parsed === 0) return Infinity
  return Math.floor(parsed)
}
module.exports.getMaxUploadFileSize = getMaxUploadFileSize

/**
 * Build a multipart parser. Uploads over the per-file size limit are aborted with 413.
 *
 * @param {Object} [opts]
 * @param {string} [opts.tempFileDir] defaults to metadata/tmp, read per request
 * @param {number} [opts.maxFileSize] bytes (Infinity = unlimited), defaults to MAX_UPLOAD_FILE_SIZE
 */
function createFileUploadParser(opts = {}) {
  return (req, res, next) => {
    const maxFileSize = opts.maxFileSize ?? getMaxUploadFileSize()
    const options = {
      defCharset: 'utf8',
      defParamCharset: 'utf8',
      useTempFiles: true,
      tempFileDir: opts.tempFileDir || Path.join(global.MetadataPath, 'tmp'),
      abortOnLimit: true,
      responseOnLimit: 'File too large'
    }
    if (Number.isFinite(maxFileSize)) {
      options.limits = { fileSize: maxFileSize }
    }
    fileUpload(options)(req, res, next)
  }
}
module.exports.createFileUploadParser = createFileUploadParser

/**
 * Multipart parser for the three routes that read req.files.
 * Reads MetadataPath per request so route registration does not depend on it.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const defaultFileUploadParser = createFileUploadParser()
function fileUploadParser(req, res, next) {
  defaultFileUploadParser(req, res, next)
}
module.exports.fileUploadParser = fileUploadParser

/**
 * Reject users without upload permission before the multipart parser writes temp files.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function requireUploadPermission(req, res, next) {
  if (!req.user?.canUpload) {
    Logger.warn(`User "${req.user?.username || 'unknown'}" attempted to upload without permission`)
    return res.sendStatus(403)
  }
  next()
}
module.exports.requireUploadPermission = requireUploadPermission

/**
 * Remove leftover upload temp files (tmp-*) from metadata/tmp.
 * Comic extraction uses the same directory with other names; those stay.
 *
 * @returns {Promise<void>}
 */
async function sweepUploadTempFiles() {
  const tmpDir = Path.join(global.MetadataPath, 'tmp')
  let names
  try {
    names = await fs.readdir(tmpDir)
  } catch (error) {
    if (error.code === 'ENOENT') return
    Logger.warn(`[FileUpload] Failed to read upload temp directory "${tmpDir}": ${error.message}`)
    return
  }

  let removed = 0
  for (const name of names) {
    if (!name.startsWith('tmp-')) continue
    const fullPath = Path.join(tmpDir, name)
    try {
      const stat = await fs.lstat(fullPath)
      if (!stat.isFile()) continue
      await fs.unlink(fullPath)
      removed++
    } catch (error) {
      if (error.code === 'ENOENT') continue
      Logger.warn(`[FileUpload] Failed to remove leftover upload temp file "${fullPath}": ${error.message}`)
    }
  }

  if (removed) {
    Logger.info(`[FileUpload] Removed ${removed} leftover upload temp file(s) from "${tmpDir}"`)
  }
}
module.exports.sweepUploadTempFiles = sweepUploadTempFiles
