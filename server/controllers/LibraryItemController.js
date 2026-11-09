const { Request, Response, NextFunction } = require('express')
const Path = require('path')
const fs = require('../libs/fsExtra')
const cron = require('../libs/nodeCron')
const uaParserJs = require('../libs/uaParser')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const Database = require('../Database')

const zipHelpers = require('../utils/zipHelpers')
const chapterSnap = require('../utils/chapterSnap')
const chapterSnapRunner = require('../utils/chapterSnapRunner')
const chapterLocate = require('../utils/chapterLocate')
const chapterbotClient = require('../utils/chapterbotClient')
const chapterbotSpeech = require('../utils/chapterbotSpeech')
const chapterSpeechCheck = require('../utils/chapterSpeechCheck')
const chapterPlan = require('../utils/autoPipeline/chapterPlan')
const unspokenHeadings = require('../utils/autoPipeline/unspokenHeadings')
const headingNumbers = require('../utils/autoPipeline/headingNumbers')
const readAlong = require('../utils/readAlong')
const { reqSupportsWebp, clampPositiveInt } = require('../utils/index')
const { ScanResult, AudioMimeType } = require('../utils/constants')
const { getAudioMimeTypeFromExtname, encodeUriPath } = require('../utils/fileUtils')
const LibraryItemScanner = require('../scanner/LibraryItemScanner')
const AudioFileScanner = require('../scanner/AudioFileScanner')
const Scanner = require('../scanner/Scanner')

const RssFeedManager = require('../managers/RssFeedManager')
const CacheManager = require('../managers/CacheManager')
const CoverManager = require('../managers/CoverManager')
const ShareManager = require('../managers/ShareManager')
const ChapterbotEpubManager = require('../managers/ChapterbotEpubManager')
const DuplicateItemManager = require('../managers/DuplicateItemManager')
const AutoPipelineManager = require('../managers/AutoPipelineManager')
const { applyChapters } = require('../utils/applyChapters')
const { getItemHealth } = require('../utils/itemHealth')
const { normalizeAutoPipelineSettings, effectiveProvider, isAudibleProvider } = require('../utils/autoPipeline/settings')

/**
 * @typedef RequestUserObject
 * @property {import('../models/User')} user
 *
 * @typedef {Request & RequestUserObject} RequestWithUser
 *
 * @typedef RequestEntityObject
 * @property {import('../models/LibraryItem')} libraryItem
 *
 * @typedef {RequestWithUser & RequestEntityObject} LibraryItemControllerRequest
 *
 * @typedef RequestLibraryFileObject
 * @property {import('../objects/files/LibraryFile')} libraryFile
 *
 * @typedef {RequestWithUser & RequestEntityObject & RequestLibraryFileObject} LibraryItemControllerRequestWithFile
 */

/**
 * Enforce per-item access for batch item routes
 *
 * @param {RequestWithUser} req
 * @param {Response} res
 * @param {import('../models/LibraryItem')[]} libraryItems
 * @returns {boolean} true if the user may access every item; false if 403 was sent
 */
function ensureUserCanAccessLibraryItemsForBatch(req, res, libraryItems) {
  for (const libraryItem of libraryItems) {
    if (!req.user.checkCanAccessLibraryItem(libraryItem)) {
      res.sendStatus(403)
      return false
    }
  }
  return true
}

class LibraryItemController {
  constructor() {}

  /**
   * GET: /api/items/:id
   * Optional query params:
   * ?include=progress,rssfeed,downloads,share
   * ?expanded=1
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async findOne(req, res) {
    const includeEntities = (req.query.include || '').split(',')
    if (req.query.expanded == 1) {
      const item = req.libraryItem.toOldJSONExpanded()

      // Include users media progress
      if (includeEntities.includes('progress')) {
        const episodeId = req.query.episode || null
        item.userMediaProgress = req.user.getOldMediaProgress(item.id, episodeId)
      }

      if (includeEntities.includes('rssfeed')) {
        const feedData = await RssFeedManager.findFeedForEntityId(item.id)
        item.rssFeed = feedData?.toOldJSONMinified() || null
      }

      if (item.mediaType === 'book' && req.user.isAdminOrUp && includeEntities.includes('share')) {
        item.mediaItemShare = ShareManager.findByMediaItemId(item.media.id)
      }

      if (item.mediaType === 'podcast' && includeEntities.includes('downloads')) {
        const downloadsInQueue = this.podcastManager.getEpisodeDownloadsInQueue(req.libraryItem.id)
        item.episodeDownloadsQueued = downloadsInQueue.map((d) => d.toJSONForClient())
        if (this.podcastManager.currentDownload?.libraryItemId === req.libraryItem.id) {
          item.episodesDownloading = [this.podcastManager.currentDownload.toJSONForClient()]
        }
      }

      return res.json(item)
    }
    res.json(req.libraryItem.toOldJSON())
  }

  /**
   * DELETE: /api/items/:id
   * Delete library item. Will delete from database and file system if hard delete is requested.
   * Optional query params:
   * ?hard=1
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async delete(req, res) {
    const hardDelete = req.query.hard == 1 // Delete from file system
    const libraryItemPath = req.libraryItem.path

    const mediaItemIds = []
    const authorIds = []
    const seriesIds = []
    if (req.libraryItem.isPodcast) {
      mediaItemIds.push(...req.libraryItem.media.podcastEpisodes.map((ep) => ep.id))
    } else {
      mediaItemIds.push(req.libraryItem.media.id)
      if (req.libraryItem.media.authors?.length) {
        authorIds.push(...req.libraryItem.media.authors.map((au) => au.id))
      }
      if (req.libraryItem.media.series?.length) {
        seriesIds.push(...req.libraryItem.media.series.map((se) => se.id))
      }
    }

    await this.handleDeleteLibraryItem(req.libraryItem.id, mediaItemIds, req.libraryItem.libraryId)
    if (hardDelete) {
      Logger.info(`[LibraryItemController] Deleting library item from file system at "${libraryItemPath}"`)
      await fs.remove(libraryItemPath).catch((error) => {
        Logger.error(`[LibraryItemController] Failed to delete library item from file system at "${libraryItemPath}"`, error)
      })
    }

    if (authorIds.length) {
      await this.checkRemoveAuthorsWithNoBooks(authorIds)
    }
    if (seriesIds.length) {
      await this.checkRemoveEmptySeries(seriesIds)
    }

    await Database.resetLibraryIssuesFilterData(req.libraryItem.libraryId)
    res.sendStatus(200)
  }

  static handleDownloadError(error, res) {
    if (!res.headersSent) {
      if (error.code === 'ENOENT') {
        return res.status(404).send('File not found')
      } else {
        return res.status(500).send('Download failed')
      }
    }
  }

  /**
   * GET: /api/items/:id/download
   * Download library item. Zip file if multiple files.
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async download(req, res) {
    if (!req.user.canDownload) {
      Logger.warn(`User "${req.user.username}" attempted to download without permission`)
      return res.sendStatus(403)
    }
    const libraryItemPath = req.libraryItem.path
    const itemTitle = req.libraryItem.media.title

    Logger.info(`[LibraryItemController] User "${req.user.username}" requested download for item "${itemTitle}" at "${libraryItemPath}"`)

    try {
      // If library item is a single file in root dir then no need to zip
      if (req.libraryItem.isFile) {
        // Express does not set the correct mimetype for m4b files so use our defined mimetypes if available
        const audioMimeType = getAudioMimeTypeFromExtname(Path.extname(libraryItemPath))
        if (audioMimeType) {
          res.setHeader('Content-Type', audioMimeType)
        }
        await new Promise((resolve, reject) => res.download(libraryItemPath, req.libraryItem.relPath, (error) => (error ? reject(error) : resolve())))
      } else {
        const filename = `${itemTitle}.zip`
        await zipHelpers.zipDirectoryPipe(libraryItemPath, filename, res)
      }
      Logger.info(`[LibraryItemController] Downloaded item "${itemTitle}" at "${libraryItemPath}"`)
    } catch (error) {
      Logger.error(`[LibraryItemController] Download failed for item "${itemTitle}" at "${libraryItemPath}"`, error)
      LibraryItemController.handleDownloadError(error, res)
    }
  }

  /**
   * PATCH: /items/:id/media
   * Update media for a library item. Will create new authors & series when necessary
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async updateMedia(req, res) {
    const mediaPayload = req.body

    if (mediaPayload.url) {
      await LibraryItemController.prototype.uploadCover.bind(this)(req, res, false)
      if (res.writableEnded || res.headersSent) return
    }

    // Podcast specific
    let isPodcastAutoDownloadUpdated = false
    if (req.libraryItem.isPodcast) {
      if (mediaPayload.autoDownloadEpisodes !== undefined && req.libraryItem.media.autoDownloadEpisodes !== mediaPayload.autoDownloadEpisodes) {
        isPodcastAutoDownloadUpdated = true
      } else if (mediaPayload.autoDownloadSchedule !== undefined && req.libraryItem.media.autoDownloadSchedule !== mediaPayload.autoDownloadSchedule) {
        isPodcastAutoDownloadUpdated = true
      }

      if (mediaPayload.autoDownloadSchedule && !cron.validate(mediaPayload.autoDownloadSchedule)) {
        Logger.error(`[LibraryItemController] Invalid auto download schedule cron expression "${mediaPayload.autoDownloadSchedule}" for library item "${req.libraryItem.media.title}"`)
        return res.status(400).send('Invalid auto download schedule cron expression')
      }
    }

    let hasUpdates = (await req.libraryItem.media.updateFromRequest(mediaPayload)) || mediaPayload.url

    if (req.libraryItem.isBook && Array.isArray(mediaPayload.metadata?.series)) {
      const seriesUpdateData = await req.libraryItem.media.updateSeriesFromRequest(mediaPayload.metadata.series, req.libraryItem.libraryId)
      if (seriesUpdateData?.seriesRemoved.length) {
        // Check remove empty series
        Logger.debug(`[LibraryItemController] Series were removed from book. Check if series are now empty.`)
        await this.checkRemoveEmptySeries(seriesUpdateData.seriesRemoved.map((se) => se.id))
      }
      if (seriesUpdateData?.seriesAdded.length) {
        // Add series to filter data
        seriesUpdateData.seriesAdded.forEach((se) => {
          Database.addSeriesToFilterData(req.libraryItem.libraryId, se.name, se.id)
        })
      }
      seriesUpdateData?.seriesRenamed?.forEach((se) => {
        Database.renameSeriesInFilterData(req.libraryItem.libraryId, se.id, se.name)
      })
      if (seriesUpdateData?.hasUpdates) {
        hasUpdates = true
      }
    }

    if (req.libraryItem.isBook && Array.isArray(mediaPayload.metadata?.authors)) {
      const authorNames = mediaPayload.metadata.authors.map((au) => (typeof au.name === 'string' ? au.name.trim() : null)).filter((au) => au)
      const authorUpdateData = await req.libraryItem.media.updateAuthorsFromRequest(authorNames, req.libraryItem.libraryId)
      if (authorUpdateData?.authorsRemoved.length) {
        // Check remove empty authors
        Logger.debug(`[LibraryItemController] Authors were removed from book. Check if authors are now empty.`)
        await this.checkRemoveAuthorsWithNoBooks(authorUpdateData.authorsRemoved.map((au) => au.id))
        hasUpdates = true
      }
      if (authorUpdateData?.authorsAdded.length) {
        // Add authors to filter data
        authorUpdateData.authorsAdded.forEach((au) => {
          Database.addAuthorToFilterData(req.libraryItem.libraryId, au.name, au.id)
        })
        hasUpdates = true
      }
      if (authorUpdateData?.authorsRenamed?.length) {
        authorUpdateData.authorsRenamed.forEach((au) => {
          Database.renameAuthorInFilterData(req.libraryItem.libraryId, au.id, au.name)
        })
        hasUpdates = true
      }
    }

    if (hasUpdates) {
      req.libraryItem.changed('updatedAt', true)
      await req.libraryItem.save()

      await req.libraryItem.saveMetadataFile()

      if (isPodcastAutoDownloadUpdated) {
        this.cronManager.checkUpdatePodcastCron(req.libraryItem)
      }

      Logger.debug(`[LibraryItemController] Updated library item media ${req.libraryItem.media.title}`)
      SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
      // Title, author, ASIN or ISBN may have changed (#5676)
      DuplicateItemManager.scheduleCheck(req.libraryItem.libraryId)
    }
    res.json({
      updated: hasUpdates,
      libraryItem: req.libraryItem.toOldJSON()
    })
  }

  /**
   * POST: /api/items/:id/cover
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   * @param {boolean} [updateAndReturnJson=true] - Allows the function to be used for both direct API calls and internally
   */
  async uploadCover(req, res, updateAndReturnJson = true) {
    if (!req.user.canUpload) {
      Logger.warn(`User "${req.user.username}" attempted to upload a cover without permission`)
      return res.sendStatus(403)
    }

    let result = null
    if (req.body?.url) {
      Logger.debug(`[LibraryItemController] Requesting download cover from url "${req.body.url}"`)
      result = await CoverManager.downloadCoverFromUrlNew(req.body.url, req.libraryItem.id, req.libraryItem.isFile ? null : req.libraryItem.path)
    } else if (req.files?.cover) {
      Logger.debug(`[LibraryItemController] Handling uploaded cover`)
      result = await CoverManager.uploadCover(req.libraryItem, req.files.cover)
    } else {
      return res.status(400).send('Invalid request no file or url')
    }

    if (result?.error) {
      return res.status(400).send(result.error)
    } else if (!result?.cover) {
      return res.status(500).send('Unknown error occurred')
    }

    req.libraryItem.media.coverPath = result.cover
    req.libraryItem.media.changed('coverPath', true)
    await req.libraryItem.media.save()

    if (updateAndReturnJson) {
      // client uses updatedAt timestamp in URL to force refresh cover
      req.libraryItem.changed('updatedAt', true)
      await req.libraryItem.save()

      SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
      res.json({
        success: true,
        cover: result.cover
      })
    }
  }

  /**
   * PATCH: /api/items/:id/cover
   *
   * This is used when updating the cover to a local image library file for the library item
   * TODO: In the next API this should be using an inode or similar instead of a file path
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async updateCover(req, res) {
    if (!req.body.cover) {
      return res.status(400).send('Invalid request no cover path')
    }

    // Must be a cover file path inside the libraryFiles array
    const validationResult = await CoverManager.validateCoverPath(req.body.cover, req.libraryItem)
    if (validationResult.error) {
      return res.status(500).send(validationResult.error)
    }
    if (validationResult.updated) {
      req.libraryItem.media.coverPath = validationResult.cover
      req.libraryItem.media.changed('coverPath', true)
      await req.libraryItem.media.save()

      // client uses updatedAt timestamp in URL to force refresh cover
      req.libraryItem.changed('updatedAt', true)
      await req.libraryItem.save()

      SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
    }
    res.json({
      success: true,
      cover: validationResult.cover
    })
  }

  /**
   * DELETE: /api/items/:id/cover
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async removeCover(req, res) {
    if (req.libraryItem.media.coverPath) {
      req.libraryItem.media.coverPath = null
      req.libraryItem.media.changed('coverPath', true)
      await req.libraryItem.media.save()

      // client uses updatedAt timestamp in URL to force refresh cover
      req.libraryItem.changed('updatedAt', true)
      await req.libraryItem.save()

      await CacheManager.purgeCoverCache(req.libraryItem.id)

      SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
    }

    res.sendStatus(200)
  }

  /**
   * GET: /api/items/:id/cover
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getCover(req, res) {
    const {
      query: { width, height, format, raw }
    } = req

    if (req.query.ts) res.set('Cache-Control', 'private, max-age=86400')

    const libraryItemId = req.params.id
    if (!libraryItemId) {
      return res.sendStatus(400)
    }

    if (raw) {
      const coverPath = await Database.libraryItemModel.getCoverPath(libraryItemId)
      if (!coverPath || !(await fs.pathExists(coverPath))) {
        return res.sendStatus(404)
      }
      // any value
      if (global.XAccel) {
        const encodedURI = encodeUriPath(global.XAccel + coverPath)
        Logger.debug(`Use X-Accel to serve static file ${encodedURI}`)
        return res.status(204).header({ 'X-Accel-Redirect': encodedURI }).send()
      }
      return res.sendFile(coverPath)
    }

    const options = {
      format: format || (reqSupportsWebp(req) ? 'webp' : 'jpeg'),
      height: clampPositiveInt(height ? parseInt(height) : null, 4096),
      width: clampPositiveInt(width ? parseInt(width) : null, 4096)
    }
    return CacheManager.handleCoverCache(res, libraryItemId, options)
  }

  /**
   * POST: /api/items/:id/play
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  startPlaybackSession(req, res) {
    if (!req.libraryItem.hasAudioTracks) {
      Logger.error(`[LibraryItemController] startPlaybackSession cannot playback ${req.libraryItem.id}`)
      return res.sendStatus(404)
    }

    this.playbackSessionManager.startSessionRequest(req, res, null)
  }

  /**
   * POST: /api/items/:id/play/:episodeId
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  startEpisodePlaybackSession(req, res) {
    if (!req.libraryItem.isPodcast) {
      Logger.error(`[LibraryItemController] startEpisodePlaybackSession invalid media type ${req.libraryItem.id}`)
      return res.sendStatus(400)
    }

    const episodeId = req.params.episodeId
    if (!req.libraryItem.media.podcastEpisodes.some((ep) => ep.id === episodeId)) {
      Logger.error(`[LibraryItemController] startPlaybackSession episode ${episodeId} not found for item ${req.libraryItem.id}`)
      return res.sendStatus(404)
    }

    this.playbackSessionManager.startSessionRequest(req, res, episodeId)
  }

  /**
   * PATCH: /api/items/:id/tracks
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async updateTracks(req, res) {
    const orderedFileData = req.body?.orderedFileData

    if (!req.libraryItem.isBook) {
      Logger.error(`[LibraryItemController] updateTracks invalid media type ${req.libraryItem.id}`)
      return res.sendStatus(400)
    }
    if (!Array.isArray(orderedFileData) || !orderedFileData.length) {
      Logger.error(`[LibraryItemController] updateTracks invalid orderedFileData ${req.libraryItem.id}`)
      return res.sendStatus(400)
    }
    // Ensure that each orderedFileData has a valid ino and is in the book audioFiles
    if (orderedFileData.some((fileData) => !fileData?.ino || !req.libraryItem.media.audioFiles.some((af) => af.ino === fileData.ino))) {
      Logger.error(`[LibraryItemController] updateTracks invalid orderedFileData ${req.libraryItem.id}`)
      return res.sendStatus(400)
    }

    let index = 1
    const updatedAudioFiles = orderedFileData.map((fileData) => {
      const audioFile = req.libraryItem.media.audioFiles.find((af) => af.ino === fileData.ino)
      audioFile.manuallyVerified = true
      audioFile.exclude = !!fileData.exclude
      if (audioFile.exclude) {
        audioFile.index = -1
      } else {
        audioFile.index = index++
      }
      return audioFile
    })
    updatedAudioFiles.sort((a, b) => a.index - b.index)

    req.libraryItem.media.audioFiles = updatedAudioFiles
    req.libraryItem.media.changed('audioFiles', true)
    // Excluding or including a track changes the playable duration (#5311)
    req.libraryItem.media.duration = Database.bookModel.getDurationFromAudioFiles(updatedAudioFiles)
    await req.libraryItem.media.save()

    SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
    res.json(req.libraryItem.toOldJSON())
  }

  /**
   * POST /api/items/:id/match
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async match(req, res) {
    const reqBody = req.body || {}

    const options = {}
    const matchOptions = ['provider', 'title', 'author', 'isbn', 'asin']
    for (const key of matchOptions) {
      if (reqBody[key] && typeof reqBody[key] === 'string') {
        options[key] = reqBody[key]
      }
    }
    if (reqBody.overrideCover !== undefined) {
      options.overrideCover = !!reqBody.overrideCover
    }
    if (reqBody.overrideDetails !== undefined) {
      options.overrideDetails = !!reqBody.overrideDetails
    }

    const matchResult = await Scanner.quickMatchLibraryItem(this, req.libraryItem, options)
    res.json(matchResult)
  }

  /**
   * POST: /api/items/batch/delete
   * Batch delete library items. Will delete from database and file system if hard delete is requested.
   * Optional query params:
   * ?hard=1
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchDelete(req, res) {
    if (!req.user.canDelete) {
      Logger.warn(`[LibraryItemController] User "${req.user.username}" attempted to delete without permission`)
      return res.sendStatus(403)
    }
    const hardDelete = req.query.hard == 1 // Delete files from filesystem

    const { libraryItemIds } = req.body
    if (!libraryItemIds?.length || !Array.isArray(libraryItemIds)) {
      return res.status(400).send('Invalid request body')
    }

    const itemsToDelete = await Database.libraryItemModel.findAllExpandedWhere({
      id: libraryItemIds
    })

    if (!itemsToDelete.length) {
      return res.sendStatus(404)
    }

    // Ensure user has permission to delete these library items
    if (!ensureUserCanAccessLibraryItemsForBatch(req, res, itemsToDelete)) {
      return
    }

    const libraryId = itemsToDelete[0].libraryId

    // Collect series & authors of all deleted books and check them once after all items are deleted
    const seriesIds = new Set()
    const authorIds = new Set()

    for (const libraryItem of itemsToDelete) {
      const libraryItemPath = libraryItem.path
      Logger.info(`[LibraryItemController] (${hardDelete ? 'Hard' : 'Soft'}) deleting Library Item "${libraryItem.media.title}" with id "${libraryItem.id}"`)
      const mediaItemIds = []
      if (libraryItem.isPodcast) {
        mediaItemIds.push(...libraryItem.media.podcastEpisodes.map((ep) => ep.id))
      } else {
        mediaItemIds.push(libraryItem.media.id)
        libraryItem.media.series?.forEach((se) => seriesIds.add(se.id))
        libraryItem.media.authors?.forEach((au) => authorIds.add(au.id))
      }
      await this.handleDeleteLibraryItem(libraryItem.id, mediaItemIds, libraryItem.libraryId)
      if (hardDelete) {
        Logger.info(`[LibraryItemController] Deleting library item from file system at "${libraryItemPath}"`)
        await fs.remove(libraryItemPath).catch((error) => {
          Logger.error(`[LibraryItemController] Failed to delete library item from file system at "${libraryItemPath}"`, error)
        })
      }
    }

    if (seriesIds.size) {
      await this.checkRemoveEmptySeries([...seriesIds])
    }
    if (authorIds.size) {
      await this.checkRemoveAuthorsWithNoBooks([...authorIds])
    }

    await Database.resetLibraryIssuesFilterData(libraryId)

    res.sendStatus(200)
  }

  /**
   * POST: /api/items/batch/update
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchUpdate(req, res) {
    if (!req.user.canUpdate) {
      Logger.warn(`[LibraryItemController] User "${req.user.username}" attempted to batch update without permission`)
      return res.sendStatus(403)
    }

    const updatePayloads = req.body
    if (!Array.isArray(updatePayloads) || !updatePayloads.length) {
      Logger.error(`[LibraryItemController] Batch update failed. Invalid payload`)
      return res.sendStatus(400)
    }

    // Ensure that each update payload has a unique library item id
    const libraryItemIds = [...new Set(updatePayloads.map((up) => up?.id).filter((id) => id))]
    if (!libraryItemIds.length || libraryItemIds.length !== updatePayloads.length) {
      Logger.error(`[LibraryItemController] Batch update failed. Each update payload must have a unique library item id`)
      return res.sendStatus(400)
    }

    // Get all library items to update
    const libraryItems = await Database.libraryItemModel.findAllExpandedWhere({
      id: libraryItemIds
    })
    if (updatePayloads.length !== libraryItems.length) {
      Logger.error(`[LibraryItemController] Batch update failed. Not all library items found`)
      return res.sendStatus(404)
    }

    // Ensure user has permission to update these library items
    if (!ensureUserCanAccessLibraryItemsForBatch(req, res, libraryItems)) {
      return
    }

    let itemsUpdated = 0

    const seriesIdsRemoved = []
    const authorIdsRemoved = []

    const libraryItemMap = new Map(libraryItems.map((li) => [li.id, li]))

    for (const updatePayload of updatePayloads) {
      const mediaPayload = updatePayload.mediaPayload
      const libraryItem = libraryItemMap.get(updatePayload.id)

      if (libraryItem.isPodcast && mediaPayload.autoDownloadSchedule && !cron.validate(mediaPayload.autoDownloadSchedule)) {
        Logger.warn(`[LibraryItemController] Invalid auto download schedule cron expression "${mediaPayload.autoDownloadSchedule}" for library item "${libraryItem.media.title}" - skipping update`)
        continue
      }

      let hasUpdates = await libraryItem.media.updateFromRequest(mediaPayload)

      if (libraryItem.isBook && Array.isArray(mediaPayload.metadata?.series)) {
        const seriesUpdateData = await libraryItem.media.updateSeriesFromRequest(mediaPayload.metadata.series, libraryItem.libraryId)
        if (seriesUpdateData?.seriesRemoved.length) {
          seriesIdsRemoved.push(...seriesUpdateData.seriesRemoved.map((se) => se.id))
        }
        if (seriesUpdateData?.seriesAdded.length) {
          seriesUpdateData.seriesAdded.forEach((se) => {
            Database.addSeriesToFilterData(libraryItem.libraryId, se.name, se.id)
          })
        }
        seriesUpdateData?.seriesRenamed?.forEach((se) => {
          Database.renameSeriesInFilterData(libraryItem.libraryId, se.id, se.name)
        })
        if (seriesUpdateData?.hasUpdates) {
          hasUpdates = true
        }
      }

      if (libraryItem.isBook && Array.isArray(mediaPayload.metadata?.authors)) {
        const authorNames = mediaPayload.metadata.authors.map((au) => (typeof au.name === 'string' ? au.name.trim() : null)).filter((au) => au)
        const authorUpdateData = await libraryItem.media.updateAuthorsFromRequest(authorNames, libraryItem.libraryId)
        if (authorUpdateData?.authorsRemoved.length) {
          authorIdsRemoved.push(...authorUpdateData.authorsRemoved.map((au) => au.id))
          hasUpdates = true
        }
        if (authorUpdateData?.authorsAdded.length) {
          authorUpdateData.authorsAdded.forEach((au) => {
            Database.addAuthorToFilterData(libraryItem.libraryId, au.name, au.id)
          })
          hasUpdates = true
        }
        if (authorUpdateData?.authorsRenamed?.length) {
          authorUpdateData.authorsRenamed.forEach((au) => {
            Database.renameAuthorInFilterData(libraryItem.libraryId, au.id, au.name)
          })
          hasUpdates = true
        }
      }

      if (hasUpdates) {
        libraryItem.changed('updatedAt', true)
        await libraryItem.save()

        await libraryItem.saveMetadataFile()

        Logger.debug(`[LibraryItemController] Updated library item media "${libraryItem.media.title}"`)
        SocketAuthority.libraryItemEmitter('item_updated', libraryItem)
        DuplicateItemManager.scheduleCheck(libraryItem.libraryId)
        itemsUpdated++
      }
    }

    if (seriesIdsRemoved.length) {
      await this.checkRemoveEmptySeries(seriesIdsRemoved)
    }
    if (authorIdsRemoved.length) {
      await this.checkRemoveAuthorsWithNoBooks(authorIdsRemoved)
    }

    res.json({
      success: true,
      updates: itemsUpdated
    })
  }

  /**
   * POST: /api/items/batch/get
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchGet(req, res) {
    const libraryItemIds = req.body.libraryItemIds || []
    if (!libraryItemIds.length) {
      return res.status(403).send('Invalid payload')
    }
    const libraryItems = await Database.libraryItemModel.findAllExpandedWhere({
      id: libraryItemIds
    })
    // Ensure user has permission to access these library items
    if (!ensureUserCanAccessLibraryItemsForBatch(req, res, libraryItems)) {
      return
    }
    res.json({
      libraryItems: libraryItems.map((li) => li.toOldJSONExpanded())
    })
  }

  /**
   * POST: /api/items/batch/quickmatch
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchQuickMatch(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`Non-admin user "${req.user.username}" other than admin attempted to batch quick match library items`)
      return res.sendStatus(403)
    }

    let itemsUpdated = 0
    let itemsUnmatched = 0

    if (!req.body.libraryItemIds?.length) {
      return res.sendStatus(400)
    }

    const libraryItems = await Database.libraryItemModel.findAllExpandedWhere({
      id: req.body.libraryItemIds
    })
    if (!libraryItems?.length) {
      return res.sendStatus(400)
    }

    res.sendStatus(200)

    const reqBodyOptions = req.body.options || {}
    const options = {}
    if (reqBodyOptions.provider && typeof reqBodyOptions.provider === 'string') {
      options.provider = reqBodyOptions.provider
    }
    if (reqBodyOptions.overrideCover !== undefined) {
      options.overrideCover = !!reqBodyOptions.overrideCover
    }
    if (reqBodyOptions.overrideDetails !== undefined) {
      options.overrideDetails = !!reqBodyOptions.overrideDetails
    }

    for (const libraryItem of libraryItems) {
      // The response was already sent: one failing item must not stop the batch or reject unhandled (#5215)
      let matchResult = null
      try {
        matchResult = await Scanner.quickMatchLibraryItem(this, libraryItem, options)
      } catch (error) {
        Logger.error(`[LibraryItemController] Batch quick match failed for "${libraryItem.media?.title}"`, error)
        itemsUnmatched++
        continue
      }
      if (matchResult.updated) {
        itemsUpdated++
      } else if (matchResult.warning) {
        itemsUnmatched++
      }
    }

    const result = {
      success: itemsUpdated > 0,
      updates: itemsUpdated,
      unmatched: itemsUnmatched
    }
    SocketAuthority.clientEmitter(req.user.id, 'batch_quickmatch_complete', result)
  }

  /**
   * POST: /api/items/batch/scan
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchScan(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`Non-admin user "${req.user.username}" other than admin attempted to batch scan library items`)
      return res.sendStatus(403)
    }

    if (!req.body.libraryItemIds?.length) {
      return res.sendStatus(400)
    }

    const libraryItems = await Database.libraryItemModel.findAll({
      where: {
        id: req.body.libraryItemIds
      },
      attributes: ['id', 'libraryId', 'isFile']
    })
    if (!libraryItems?.length) {
      return res.sendStatus(400)
    }

    res.sendStatus(200)

    const libraryId = libraryItems[0].libraryId
    for (const libraryItem of libraryItems) {
      if (libraryItem.isFile) {
        Logger.warn(`[LibraryItemController] Re-scanning file library items not yet supported`)
      } else {
        try {
          await LibraryItemScanner.scanLibraryItem(libraryItem.id)
        } catch (error) {
          // The response was already sent: one failing item must not stop the batch (#5319)
          Logger.error(`[LibraryItemController] Batch scan failed for library item "${libraryItem.id}"`, error)
        }
      }
    }

    await Database.resetLibraryIssuesFilterData(libraryId)
    DuplicateItemManager.scheduleCheck(libraryId)
  }

  /**
   * POST: /api/items/:id/scan
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async scan(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.error(`[LibraryItemController] Non-admin user "${req.user.username}" attempted to scan library item`)
      return res.sendStatus(403)
    }

    if (req.libraryItem.isFile) {
      Logger.error(`[LibraryItemController] Re-scanning file library items not yet supported`)
      return res.sendStatus(500)
    }

    const result = await LibraryItemScanner.scanLibraryItem(req.libraryItem.id)
    await Database.resetLibraryIssuesFilterData(req.libraryItem.libraryId)
    DuplicateItemManager.scheduleCheck(req.libraryItem.libraryId)
    res.json({
      result: Object.keys(ScanResult).find((key) => ScanResult[key] == result)
    })
  }

  /**
   * GET: /api/items/:id/metadata-object
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  getMetadataObject(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.error(`[LibraryItemController] Non-admin user "${req.user.username}" attempted to get metadata object`)
      return res.sendStatus(403)
    }

    if (req.libraryItem.isMissing || !req.libraryItem.isBook || !req.libraryItem.media.includedAudioFiles.length) {
      Logger.error(`[LibraryItemController] getMetadataObject: Invalid library item "${req.libraryItem.media.title}"`)
      return res.sendStatus(400)
    }

    res.json(this.audioMetadataManager.getMetadataObjectForApi(req.libraryItem))
  }

  /**
   * POST: /api/items/:id/chapters
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async updateMediaChapters(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted to update chapters with invalid permissions`)
      return res.sendStatus(403)
    }

    if (req.libraryItem.isMissing || !req.libraryItem.isBook || !req.libraryItem.media.hasAudioTracks) {
      Logger.error(`[LibraryItemController] Invalid library item`)
      return res.sendStatus(500)
    }

    if (!Array.isArray(req.body.chapters) || req.body.chapters.some((c) => !c.title || typeof c.title !== 'string' || c.start === undefined || typeof c.start !== 'number' || c.end === undefined || typeof c.end !== 'number')) {
      Logger.error(`[LibraryItemController] Invalid payload`)
      return res.sendStatus(400)
    }

    const chapters = req.body.chapters || []
    const { updated } = await applyChapters(req.libraryItem, chapters)

    res.json({
      success: true,
      updated
    })
  }

  /**
   * POST: /api/items/:id/chapters/snap
   * Propose chapter starts snapped to pauses in the audio. Never saves anything.
   * Body (all optional): { chapters, indexes, options }.
   * When the response has complete: false, retry with chapters = that response's proposedChapters and
   * indexes = the chapters marked not-analysed. Each chapter is bounded by its neighbours' starts in the request,
   * so retrying with the original starts could cross a neighbour the first call moved.
   * options.reanchor (default true) first maps the starts onto part files named like a chapter ("Part II.mp3" for the
   * chapter "Part II"), for reference lists that drift against the audio; the response then has a `reanchor` object.
   * options.verify = true adds the chapterbot speech check (only when CHAPTERBOT_* is configured, 400 otherwise):
   * it fills each chapter's `speech` and may lower confidence. With options.locate (default true) a heading not heard
   * at its start is searched for in a wider transcript and the start moves there (reason heading-located). It makes the request
   * longer (seconds per chapter, at most chapterbotSpeech.MAX_VERIFY_STARTS chapters, and snap plus speech check stay
   * within chapterbotSpeech.VERIFY_DEADLINE_MS so the request fits under a default 60 s proxy timeout; chapters left
   * unchecked are reported in warnings, to be resent with "indexes").
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  /**
   * POST: /api/items/:id/chapters/speech (fork, feature chapterSpeechCheck)
   * { chapters: [{ index, title, start, pause? }], titles?: [string] } (at most chapterSpeechCheck.MAX_SPEECH_STARTS
   * chapters; titles: the whole list's, by index, so a start in the list's closing run is known)
   * -> { chapters: [{ index, speech, confidence? }], unchecked: [index], warnings }
   *
   * The speech check of starts that are already snapped: no silence analysis again (POST .../chapters/snap with
   * indexes snaps those chapters again before it listens), no wide heading search, the clips of the request in one
   * sidecar call, then the second listen at starts where no heading was heard. Saves nothing.
   */
  async speechCheckChapters(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted a chapter speech check with invalid permissions`)
      return res.sendStatus(403)
    }
    const libraryItem = req.libraryItem
    if (libraryItem.isMissing || !libraryItem.isBook || !libraryItem.media.hasAudioTracks) return res.status(400).json({ error: 'Item is not a book with audio tracks' })
    if (!chapterbotClient.isConfigured()) return res.status(400).json({ error: 'The speech check is not configured on this server' })
    const media = libraryItem.media
    const timeline = chapterSnap.buildTimeline(media.includedAudioFiles)
    const T = chapterSnap.computeDuration(timeline, media.duration)
    let chapters
    try {
      chapters = chapterSpeechCheck.validateSpeechChapters(req.body?.chapters, T, { max: chapterSpeechCheck.MAX_SPEECH_STARTS })
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })
    // the whole list's titles when the request sends them: the list's closing run (chapterbotSpeech.atListEnd) is
    // known only then
    const listTitles = chapterSpeechCheck.speechListTitles(req.body?.titles, chapters)
    const listComplete = !!listTitles
    const titles = listTitles || []
    if (!listComplete) for (const c of chapters) titles[c.index] = c.title
    const warnings = []
    const speech = {}
    try {
      const verifier = chapterbotSpeech.createVerifier({ titles, bookTitle: media.title || '', maxStarts: chapterSpeechCheck.MAX_SPEECH_STARTS, batchSize: chapterSpeechCheck.MAX_SPEECH_STARTS, listComplete })
      const proposals = chapters.filter((c) => c.index > 0 && c.start >= 1).map((c) => Object.freeze({ index: c.index, proposedStart: c.start, reason: 'speech' }))
      const outcome = await verifier.verify({ proposals, timeline, signal: ac.signal })
      if (ac.signal.aborted) return
      warnings.push(...(outcome.warnings || []))
      for (const v of outcome.verdicts || []) speech[String(v.index)] = { speech: v.speech, confidence: v.confidence ?? null }
      // second listen where nothing was heard, while the request has time for it (the next request does not repeat it)
      const files = chapterbotClient.mapFiles(timeline)
      const rechecks = chapters.filter((c) => speech[String(c.index)]).map((c) => ({ index: c.index, proposedStart: c.start, pause: c.pause, speech: speech[String(c.index)].speech }))
      if (rechecks.length && files.length) {
        await chapterSpeechCheck.recheckHeadings({ chapters: rechecks, speech, titles, files, signal: ac.signal, timeoutMs: 25000, listComplete })
      }
      if (ac.signal.aborted) return
      // a section shorter than its after clip is judged on its own speech, not the next chapter's heading
      const cut = chapterbotSpeech.sectionSpeech(chapters.map((c) => ({ index: c.index, start: c.start, title: c.title, speech: speech[String(c.index)]?.speech || null })))
      for (const [index, s] of cut) speech[String(index)].speech = s
      const checked = chapters.filter((c) => speech[String(c.index)]).map((c) => ({ index: c.index, speech: speech[String(c.index)].speech, ...(speech[String(c.index)].confidence ? { confidence: speech[String(c.index)].confidence } : {}) }))
      const unchecked = proposals.filter((p) => !speech[String(p.index)]).map((p) => p.index)
      res.json({ chapters: checked, unchecked, warnings })
    } catch (error) {
      if (ac.signal.aborted) return
      Logger.error(`[LibraryItemController] Chapter speech check for "${libraryItem.id}" failed`, error)
      return res.status(500).json({ error: 'Speech check failed' })
    }
  }

  /**
   * POST: /api/items/:id/chapters/retitle (fork, feature chapterSpeechCheck)
   * { chapters: [{ index, title, start, speech?, pause?, confidence?, delta? }] } (the whole list, in order) -> { offset,
   * rows: [{index, from, to, confident, why}], unspoken: { confirmed: [index], spokenTitles: [{index, title}] },
 * numbering: { confirmed: [{index, why}] } },
   * offset null when the speech shows no title shift for the whole list (chapterPlan.titlesFromSpeech: rows then only for
 * the stretches whose numbers are off, headingNumbers.sequenceRetitle). `numbering`: starts whose heard number differs
 * from the title's for a reason the neighbouring starts explain (headingNumbers.confirmNumbering; why
 * 'heard-after-heading' | 'heard-as-label' | 'number-misheard'). Offset 0 with the closing credits or back
 * matter of an unshifted placeholder list (chapterPlan.closingMatterFromSpeech). `unspoken`: the starts confirmed by
   * the chapter gap in a book whose narrator does not read the headings, and the headings read in their place
   * (unspokenHeadings.findUnspokenHeadings; needs pause, confidence and delta from the snap). `partStarts` (only when there are
   * any): [{index, why}], the starts where a part of the book and a chapter share one start (chapterPlan.findPartStarts),
   * confirmed too.
   */
  async retitleChapters(req, res) {
    if (!req.user.canUpdate) return res.sendStatus(403)
    const libraryItem = req.libraryItem
    if (libraryItem.isMissing || !libraryItem.isBook) return res.status(400).json({ error: 'Item is not a book' })
    const media = libraryItem.media
    const T = chapterSnap.computeDuration(chapterSnap.buildTimeline(media.includedAudioFiles), media.duration)
    let chapters
    try {
      chapters = chapterSpeechCheck.validateSpeechChapters(req.body?.chapters, T, { max: 5000, withSpeech: true })
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
    chapters.sort((a, b) => a.index - b.index)
    const listed = chapters.map((c) => ({ index: c.index, title: c.title, proposedStart: c.start, speech: c.speech }))
    // no shift: the closing credits or back matter that a placeholder list counts as its last chapters (offset 0)
    const result = chapterPlan.titlesFromSpeech(listed, T) || chapterPlan.closingMatterFromSpeech(listed)
    const fromSpeech = new Set((result?.rows || []).filter((r) => r.confident && r.why !== 'renumbered').map((r) => r.index))
    const unspoken = unspokenHeadings.findUnspokenHeadings(
      chapters.map((c) => ({ index: c.index, title: c.title, speech: c.speech, pause: c.pause, confidence: c.confidence ?? undefined, delta: c.delta ?? 0 })),
      { headingConfirmed: (c) => fromSpeech.has(c.index) }
    )
    // numbers heard that differ from the titles where the neighbouring starts show the start is right
    const numbering = headingNumbers.confirmNumbering(
      chapters.map((c) => ({ index: c.index, title: c.title, speech: c.speech, pause: c.pause, confidence: c.confidence ?? undefined })),
      { headingConfirmed: (c) => fromSpeech.has(c.index) }
    )
    // a part and a chapter that share one start (chapterPlan.findPartStarts), with the titles from the speech applied
    const retitled = new Map((result?.rows || []).filter((r) => r.confident).map((r) => [r.index, r.to]))
    const partStarts = chapterPlan.findPartStarts(chapters.map((c) => ({ index: c.index, title: retitled.get(c.index) ?? c.title, start: c.start, speech: c.speech })))
    res.json({
      ...(result || { offset: null, rows: [] }),
      unspoken: { confirmed: [...unspoken.confirmed].sort((a, b) => a - b), spokenTitles: unspoken.spokenTitles },
      numbering: { confirmed: [...numbering.entries()].sort((a, b) => a[0] - b[0]).map(([index, why]) => ({ index, why })) },
      ...(partStarts.size ? { partStarts: [...partStarts].map(([index, why]) => ({ index, why })).sort((a, b) => a.index - b.index) } : {})
    })
  }

  async snapMediaChapters(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted to snap chapters with invalid permissions`)
      return res.sendStatus(403)
    }

    const libraryItem = req.libraryItem
    if (libraryItem.isMissing || !libraryItem.isBook || !libraryItem.media.hasAudioTracks) {
      return res.status(400).json({ error: 'Item is not a book with audio tracks' })
    }

    const media = libraryItem.media
    const timeline = chapterSnap.buildTimeline(media.includedAudioFiles)
    const T = chapterSnap.computeDuration(timeline, media.duration)
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}

    let options, chapters, indexes
    try {
      options = chapterSnap.parseOptions(body.options, { verifyAvailable: chapterbotClient.isConfigured() })
      chapters = chapterSnap.validateChapters(body.chapters ?? media.chapters ?? [], T)
      indexes = chapterSnap.validateIndexes(body.indexes, chapters.length)
    } catch (error) {
      if (error instanceof chapterSnap.SnapInputError) return res.status(400).json(error.index === undefined ? { error: error.message } : { error: error.message, index: error.index })
      Logger.error(`[LibraryItemController] Invalid chapter snap request`, error)
      return res.status(400).json({ error: 'Invalid request body' })
    }

    const slot = chapterSnapRunner.acquire(libraryItem.id, req.user?.id)
    if (!slot.ok) return res.status(slot.status).json({ error: slot.error })

    const ac = new AbortController()
    // res, not req: on Node 16+ req 'close' fires as soon as the body has been read
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })

    const verifiers = []
    if (options.verify) {
      const titles = chapters.map((chapter, i) => chapterSnap.resolveTitle(chapter.title, media.chapters, i))
      const plain = chapterbotSpeech.createVerifier({ titles, bookTitle: media.title || '', skipReasons: chapterSnap.SKIP_REASONS })
      // options.locate (default on): headings not heard at their start are searched for in a wider transcript
      verifiers.push(options.locate ? chapterLocate.createLocator({ titles, bookTitle: media.title || '', skipReasons: chapterSnap.SKIP_REASONS, leadSec: options.leadSec, cacheKey: `${libraryItem.id}:${T.toFixed(3)}`, fallback: plain }) : plain)
    }

    try {
      const result = await chapterSnapRunner.runSnap({
        libraryItemId: libraryItem.id,
        timeline,
        T,
        chapters,
        itemChapters: media.chapters,
        indexes,
        options,
        signal: ac.signal,
        deadlineMs: chapterSnapRunner.DEADLINE_MS,
        verifiers
      })
      if (ac.signal.aborted) return
      res.json(result)
    } catch (error) {
      if (ac.signal.aborted || error.code === 'SNAP_ABORTED') {
        Logger.info(`[LibraryItemController] Chapter snap for "${libraryItem.id}" canceled by client disconnect`)
        return
      }
      if (error instanceof chapterSnap.SnapInputError) return res.status(400).json({ error: error.message })
      if (error.code === 'ALL_FAILED') {
        Logger.error(`[LibraryItemController] Chapter snap for "${libraryItem.id}" failed: silence detection failed for every segment`)
        return res.status(500).json({ error: 'Silence detection failed' })
      }
      Logger.error(`[LibraryItemController] Chapter snap for "${libraryItem.id}" failed`, error)
      return res.status(500).json({ error: 'Chapter snap failed' })
    } finally {
      slot.release()
    }
  }

  /**
   * GET: /api/items/:id/health[?measure=1]
   * Fork only: what is probably wrong with a book (MP3 lengths, match, chapters) and the step that comes first in
   * fixing it, see utils/itemHealth.js. Reads only the database and memory; measure=1 (admin) first measures MP3s
   * without a seek header (reads those files once, the result is cached on the audio files).
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getHealth(req, res) {
    if (!req.user.canUpdate) {
      Logger.warn(`[LibraryItemController] User "${req.user.username}" attempted to get the health of an item without update permission`)
      return res.sendStatus(403)
    }
    const libraryItem = req.libraryItem
    if (!libraryItem.isBook) return res.status(400).json({ error: 'Item is not a book' })
    const media = libraryItem.media
    if (req.query.measure === '1') {
      if (!req.user.isAdminOrUp) return res.sendStatus(403)
      if (media.hasAudioTracks) await this.mp3SeekIndexManager.measure(libraryItem)
    }

    const library = await Database.libraryModel.findByPk(libraryItem.libraryId)
    const settings = normalizeAutoPipelineSettings(library?.settings?.autoPipeline)
    res.json(
      getItemHealth({
        libraryItem,
        pipelineState: AutoPipelineManager.getState(libraryItem.id),
        scannerChapters: AutoPipelineManager.getScannerChapters(media.title, media.includedAudioFiles),
        processing: this.mp3SeekIndexManager.getIsLibraryItemQueuedOrProcessing(libraryItem.id),
        autoFix: {
          available: AutoPipelineManager.enabled && media.hasAudioTracks && isAudibleProvider(effectiveProvider(library, settings)),
          autoRepair: settings.autoRepairSeekIndex,
          minConfidence: AutoPipelineManager.FIX_MIN_CONFIDENCE
        }
      })
    )
  }

  /**
   * POST: /api/items/:id/epub
   * Build an EPUB from the book's audio with the chapterbot sidecar (optional, see utils/chapterbotClient.js).
   * The server follows the job, writes "<Title> (from audio).epub" into the item folder (never overwriting),
   * rescans the item (the EPUB becomes the primary ebook only when the book has none, else it is supplementary)
   * and emits chapterbot_epub_done / chapterbot_epub_failed to the requesting user, and
   * chapterbot_epub_updated to everyone who can access the item.
   * One job per item; running jobs are persisted and followed again after a server restart.
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async startEpubJob(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted to start an EPUB job with invalid permissions`)
      return res.sendStatus(403)
    }
    try {
      const job = await ChapterbotEpubManager.start(req.libraryItem, req.user)
      res.status(202).json(job)
    } catch (error) {
      if (error instanceof ChapterbotEpubManager.EpubJobError) {
        const body = { error: error.message }
        if (error.jobId) body.jobId = error.jobId
        return res.status(error.status).json(body)
      }
      Logger.error(`[LibraryItemController] Starting EPUB job for "${req.libraryItem.id}" failed`, error)
      res.status(500).json({ error: 'Starting the EPUB job failed' })
    }
  }

  /**
   * GET: /api/items/:id/epub
   * The item's current EPUB job (or its latest one, kept for a day after it ended), without a job id, so any viewer
   * sees the progress of a job started elsewhere (another browser, another user, the auto pipeline).
   * Read only: any user who can access the item may call it. 404 when the item has no job.
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getCurrentEpubJob(req, res) {
    const job = await ChapterbotEpubManager.getCurrent(req.libraryItem.id)
    if (!job) return res.status(404).json({ error: 'No EPUB job for this item' })
    res.json(job)
  }

  /**
   * GET: /api/items/:id/epub/:jobId
   * Status of the item's EPUB job: { jobId, status (queued|running|downloading|done|failed|cancelled), stage, progress, ... }
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getEpubJob(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted to get an EPUB job with invalid permissions`)
      return res.sendStatus(403)
    }
    const job = await ChapterbotEpubManager.get(req.libraryItem.id, req.params.jobId)
    if (!job) return res.status(404).json({ error: 'No such EPUB job' })
    res.json(job)
  }

  /**
   * DELETE: /api/items/:id/epub/:jobId
   * Cancel a queued or running EPUB job. Needs canUpdate (not canDelete: nothing in the library is deleted).
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async cancelEpubJob(req, res) {
    if (!req.user.canUpdate) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" attempted to cancel an EPUB job with invalid permissions`)
      return res.sendStatus(403)
    }
    try {
      res.json(await ChapterbotEpubManager.cancel(req.libraryItem.id, req.params.jobId))
    } catch (error) {
      if (error instanceof ChapterbotEpubManager.EpubJobError) return res.status(error.status).json({ error: error.message })
      Logger.error(`[LibraryItemController] Cancelling EPUB job for "${req.libraryItem.id}" failed`, error)
      res.status(500).json({ error: 'Cancelling the EPUB job failed' })
    }
  }

  /**
   * GET: /api/items/:id/ffprobe/:fileid
   * FFProbe JSON result from audio file
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getFFprobeData(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.error(`[LibraryItemController] Non-admin user "${req.user.username}" attempted to get ffprobe data`)
      return res.sendStatus(403)
    }

    const audioFile = req.libraryItem.getAudioFileWithIno(req.params.fileid)
    if (!audioFile) {
      Logger.error(`[LibraryItemController] Audio file not found with inode value ${req.params.fileid}`)
      return res.sendStatus(404)
    }

    const ffprobeData = await AudioFileScanner.probeAudioFile(audioFile.metadata.path)
    res.json(ffprobeData)
  }

  /**
   * GET api/items/:id/file/:fileid
   *
   * @param {LibraryItemControllerRequestWithFile} req
   * @param {Response} res
   */
  async getLibraryFile(req, res) {
    const libraryFile = req.libraryFile

    if (global.XAccel) {
      const encodedURI = encodeUriPath(global.XAccel + libraryFile.metadata.path)
      Logger.debug(`Use X-Accel to serve static file ${encodedURI}`)
      return res.status(204).header({ 'X-Accel-Redirect': encodedURI }).send()
    }

    // Express does not set the correct mimetype for m4b files so use our defined mimetypes if available
    const audioMimeType = getAudioMimeTypeFromExtname(Path.extname(libraryFile.metadata.path))
    if (audioMimeType) {
      res.setHeader('Content-Type', audioMimeType)
    }
    res.sendFile(libraryFile.metadata.path)
  }

  /**
   * DELETE api/items/:id/file/:fileid
   *
   * @param {LibraryItemControllerRequestWithFile} req
   * @param {Response} res
   */
  async deleteLibraryFile(req, res) {
    const libraryFile = req.libraryFile

    Logger.info(`[LibraryItemController] User "${req.user.username}" requested file delete at "${libraryFile.metadata.path}"`)

    await fs.remove(libraryFile.metadata.path).catch((error) => {
      Logger.error(`[LibraryItemController] Failed to delete library file at "${libraryFile.metadata.path}"`, error)
    })

    req.libraryItem.libraryFiles = req.libraryItem.libraryFiles.filter((lf) => lf.ino !== req.params.fileid)
    req.libraryItem.changed('libraryFiles', true)

    // Read-along data stored for this EPUB (fork feature readAlong)
    await readAlong.remove(req.libraryItem.id, req.params.fileid).catch((error) => {
      Logger.warn(`[LibraryItemController] Failed to remove read-along data of "${libraryFile.metadata.path}": ${error.message}`)
    })

    if (req.libraryItem.isBook) {
      if (req.libraryItem.media.audioFiles.some((af) => af.ino === req.params.fileid)) {
        req.libraryItem.media.audioFiles = req.libraryItem.media.audioFiles.filter((af) => af.ino !== req.params.fileid)
        req.libraryItem.media.changed('audioFiles', true)
        // Deleted track no longer counts towards the duration (#5311)
        req.libraryItem.media.duration = Database.bookModel.getDurationFromAudioFiles(req.libraryItem.media.audioFiles)
      } else if (req.libraryItem.media.ebookFile?.ino === req.params.fileid) {
        req.libraryItem.media.ebookFile = null
        req.libraryItem.media.changed('ebookFile', true)
      }
      if (!req.libraryItem.media.hasMediaFiles) {
        req.libraryItem.isMissing = true
      }
    } else if (req.libraryItem.media.podcastEpisodes.some((ep) => ep.audioFile.ino === req.params.fileid)) {
      const episodeToRemove = req.libraryItem.media.podcastEpisodes.find((ep) => ep.audioFile.ino === req.params.fileid)
      // Remove episode from all playlists
      await Database.playlistModel.removeMediaItemsFromPlaylists([episodeToRemove.id])

      // Remove episode media progress
      const numProgressRemoved = await Database.mediaProgressModel.destroy({
        where: {
          mediaItemId: episodeToRemove.id
        }
      })
      if (numProgressRemoved > 0) {
        Logger.info(`[LibraryItemController] Removed media progress for episode ${episodeToRemove.id}`)
      }

      // Remove episode
      await episodeToRemove.destroy()

      req.libraryItem.media.podcastEpisodes = req.libraryItem.media.podcastEpisodes.filter((ep) => ep.audioFile.ino !== req.params.fileid)
    }

    if (req.libraryItem.media.changed()) {
      await req.libraryItem.media.save()
    }

    await req.libraryItem.save()

    SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
    res.sendStatus(200)
  }

  /**
   * GET api/items/:id/file/:fileid/download
   * Same as GET api/items/:id/file/:fileid but allows logging and restricting downloads
   *
   * @param {LibraryItemControllerRequestWithFile} req
   * @param {Response} res
   */
  async downloadLibraryFile(req, res) {
    const libraryFile = req.libraryFile
    const ua = uaParserJs(req.headers['user-agent'])

    if (!req.user.canDownload) {
      Logger.error(`[LibraryItemController] User "${req.user.username}" without download permission attempted to download file "${libraryFile.metadata.path}"`)
      return res.sendStatus(403)
    }

    Logger.info(`[LibraryItemController] User "${req.user.username}" requested download for item "${req.libraryItem.media.title}" file at "${libraryFile.metadata.path}"`)

    if (global.XAccel) {
      const encodedURI = encodeUriPath(global.XAccel + libraryFile.metadata.path)
      Logger.debug(`Use X-Accel to serve static file ${encodedURI}`)
      return res.status(204).header({ 'X-Accel-Redirect': encodedURI }).send()
    }

    // Express does not set the correct mimetype for m4b files so use our defined mimetypes if available
    let audioMimeType = getAudioMimeTypeFromExtname(Path.extname(libraryFile.metadata.path))
    if (audioMimeType) {
      // Work-around for Apple devices mishandling Content-Type on mobile browsers:
      // https://github.com/advplyr/audiobookshelf/issues/3310
      // We actually need to check for Webkit on Apple mobile devices because this issue impacts all browsers on iOS/iPadOS/etc, not just Safari.
      const isAppleMobileBrowser = ua.device.vendor === 'Apple' && ua.device.type === 'mobile' && ua.engine.name === 'WebKit'
      if (isAppleMobileBrowser && audioMimeType === AudioMimeType.M4B) {
        audioMimeType = 'audio/m4b'
      }
      res.setHeader('Content-Type', audioMimeType)
    }

    try {
      await new Promise((resolve, reject) => res.download(libraryFile.metadata.path, libraryFile.metadata.filename, (error) => (error ? reject(error) : resolve())))
      Logger.info(`[LibraryItemController] Downloaded file "${libraryFile.metadata.path}"`)
    } catch (error) {
      Logger.error(`[LibraryItemController] Failed to download file "${libraryFile.metadata.path}"`, error)
      LibraryItemController.handleDownloadError(error, res)
    }
  }

  /**
   * GET api/items/:id/ebook/:fileid?
   * fileid is the inode value stored in LibraryFile.ino or EBookFile.ino
   * fileid is only required when reading a supplementary ebook
   * when no fileid is passed in the primary ebook will be returned
   *
   * @param {LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async getEBookFile(req, res) {
    let ebookFile = null
    if (req.params.fileid) {
      ebookFile = req.libraryItem.getLibraryFileWithIno(req.params.fileid)
      if (!ebookFile?.isEBookFile) {
        Logger.error(`[LibraryItemController] Invalid ebook file id "${req.params.fileid}"`)
        return res.status(400).send('Invalid ebook file id')
      }
    } else {
      ebookFile = req.libraryItem.media.ebookFile
    }

    if (!ebookFile) {
      Logger.error(`[LibraryItemController] No ebookFile for library item "${req.libraryItem.media.title}"`)
      return res.sendStatus(404)
    }
    const ebookFilePath = ebookFile.metadata.path

    Logger.info(`[LibraryItemController] User "${req.user.username}" requested download for item "${req.libraryItem.media.title}" ebook at "${ebookFilePath}"`)

    if (global.XAccel) {
      const encodedURI = encodeUriPath(global.XAccel + ebookFilePath)
      Logger.debug(`Use X-Accel to serve static file ${encodedURI}`)
      return res.status(204).header({ 'X-Accel-Redirect': encodedURI }).send()
    }

    try {
      await new Promise((resolve, reject) => res.sendFile(ebookFilePath, (error) => (error ? reject(error) : resolve())))
      Logger.info(`[LibraryItemController] Downloaded ebook file "${ebookFilePath}"`)
    } catch (error) {
      Logger.error(`[LibraryItemController] Failed to download ebook file "${ebookFilePath}"`, error)
      LibraryItemController.handleDownloadError(error, res)
    }
  }

  /**
   * GET api/items/:id/ebook/:fileid/readalong
   * Read-along data (sentence timings) of an EPUB made from the item's audio, see utils/readAlong.js.
   * Same access as the ebook download. 404 when the EPUB has none (the client then hides read-along).
   *
   * @param {LibraryItemControllerRequestWithFile} req
   * @param {Response} res
   */
  async getEbookReadAlong(req, res) {
    const libraryFile = req.libraryFile
    if (!libraryFile?.isEBookFile || (libraryFile.metadata?.ext || '').toLowerCase() !== '.epub') {
      Logger.error(`[LibraryItemController] Invalid EPUB file id "${req.params.fileid}" for read-along`)
      return res.status(400).send('Invalid ebook file id')
    }
    const path = await readAlong.find(req.libraryItem, libraryFile)
    if (!path) return res.sendStatus(404)
    try {
      await new Promise((resolve, reject) => res.sendFile(path, { dotfiles: 'allow', headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache' } }, (error) => (error ? reject(error) : resolve())))
    } catch (error) {
      Logger.error(`[LibraryItemController] Failed to send read-along data "${path}"`, error)
      LibraryItemController.handleDownloadError(error, res)
    }
  }

  /**
   * PATCH api/items/:id/ebook/:fileid/status
   * toggle the status of an ebook file.
   * if an ebook file is the primary ebook, then it will be changed to supplementary
   * if an ebook file is supplementary, then it will be changed to primary
   *
   * @param {LibraryItemControllerRequestWithFile} req
   * @param {Response} res
   */
  async updateEbookFileStatus(req, res) {
    if (!req.libraryItem.isBook) {
      Logger.error(`[LibraryItemController] Invalid media type for ebook file status update`)
      return res.sendStatus(400)
    }
    if (!req.libraryFile?.isEBookFile) {
      Logger.error(`[LibraryItemController] Invalid ebook file id "${req.params.fileid}"`)
      return res.status(400).send('Invalid ebook file id')
    }

    const ebookLibraryFile = req.libraryFile
    let primaryEbookFile = null

    const ebookLibraryFileInos = req.libraryItem
      .getLibraryFiles()
      .filter((lf) => lf.isEBookFile)
      .map((lf) => lf.ino)

    if (ebookLibraryFile.isSupplementary) {
      Logger.info(`[LibraryItemController] Updating ebook file "${ebookLibraryFile.metadata.filename}" to primary`)

      primaryEbookFile = ebookLibraryFile.toJSON()
      delete primaryEbookFile.isSupplementary
      delete primaryEbookFile.fileType
      primaryEbookFile.ebookFormat = ebookLibraryFile.metadata.format
    } else {
      Logger.info(`[LibraryItemController] Updating ebook file "${ebookLibraryFile.metadata.filename}" to supplementary`)
    }

    req.libraryItem.media.ebookFile = primaryEbookFile
    req.libraryItem.media.changed('ebookFile', true)
    await req.libraryItem.media.save()

    req.libraryItem.libraryFiles = req.libraryItem.libraryFiles.map((lf) => {
      if (ebookLibraryFileInos.includes(lf.ino)) {
        lf.isSupplementary = lf.ino !== primaryEbookFile?.ino
      }
      return lf
    })
    req.libraryItem.changed('libraryFiles', true)

    req.libraryItem.isMissing = !req.libraryItem.media.hasMediaFiles

    await req.libraryItem.save()

    SocketAuthority.libraryItemEmitter('item_updated', req.libraryItem)
    res.sendStatus(200)
  }

  /**
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  async middleware(req, res, next) {
    req.libraryItem = await Database.libraryItemModel.getExpandedById(req.params.id)
    if (!req.libraryItem?.media) return res.sendStatus(404)

    // Check user can access this library item
    if (!req.user.checkCanAccessLibraryItem(req.libraryItem)) {
      return res.sendStatus(403)
    }

    // For library file routes, get the library file
    if (req.params.fileid) {
      req.libraryFile = req.libraryItem.getLibraryFileWithIno(req.params.fileid)
      if (!req.libraryFile) {
        Logger.error(`[LibraryItemController] Library file "${req.params.fileid}" does not exist for library item`)
        return res.sendStatus(404)
      }
    }

    if (req.path.includes('/play')) {
      // allow POST requests using /play and /play/:episodeId
    } else if (req.method == 'DELETE' && /\/items\/[^/]+\/(epub\/[^/]+|pipeline)$/.test(req.path)) {
      // cancelling an EPUB job or dismissing the item from the auto pipeline deletes nothing in the library; the
      // handler checks canUpdate
    } else if (req.method == 'DELETE' && !req.user.canDelete) {
      Logger.warn(`[LibraryItemController] User "${req.user.username}" attempted to delete without permission`)
      return res.sendStatus(403)
    } else if ((req.method == 'PATCH' || req.method == 'POST') && !req.user.canUpdate) {
      Logger.warn(`[LibraryItemController] User "${req.user.username}" attempted to update without permission`)
      return res.sendStatus(403)
    }

    next()
  }
}
module.exports = new LibraryItemController()
