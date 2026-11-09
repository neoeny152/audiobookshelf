const axios = require('axios').default
const Logger = require('../Logger')
const { isValidASIN } = require('../utils/index')

class Audible {
  #responseTimeout = 10000

  constructor() {
    this.regionMap = {
      us: '.com',
      ca: '.ca',
      uk: '.co.uk',
      au: '.com.au',
      fr: '.fr',
      de: '.de',
      jp: '.co.jp',
      it: '.it',
      in: '.in',
      es: '.es'
    }
  }

  /**
   * Audible will sometimes send sequences with "Book 1" or "2, Dramatized Adaptation"
   * @see https://github.com/advplyr/audiobookshelf/issues/2380
   * @see https://github.com/advplyr/audiobookshelf/issues/1339
   *
   * @param {string} seriesName
   * @param {string} sequence
   * @returns {string}
   */
  cleanSeriesSequence(seriesName, sequence) {
    if (!sequence) return ''
    // match any number with optional decimal (e.g, 1 or 1.5 or .5)
    let numberFound = sequence.match(/\.\d+|\d+(?:\.\d+)?/)
    let updatedSequence = numberFound ? numberFound[0] : sequence
    if (sequence !== updatedSequence) {
      Logger.debug(`[Audible] Series "${seriesName}" sequence was cleaned from "${sequence}" to "${updatedSequence}"`)
    }
    return updatedSequence
  }

  cleanResult(item) {
    const { title, subtitle, asin, authors, narrators, publisherName, summary, releaseDate, image, genres, seriesPrimary, seriesSecondary, language, runtimeLengthMin, formatType, isbn } = item

    const series = []
    if (seriesPrimary) {
      series.push({
        series: seriesPrimary.name,
        sequence: this.cleanSeriesSequence(seriesPrimary.name, seriesPrimary.position || '')
      })
    }
    if (seriesSecondary) {
      series.push({
        series: seriesSecondary.name,
        sequence: this.cleanSeriesSequence(seriesSecondary.name, seriesSecondary.position || '')
      })
    }

    let genresCleaned = []
    let tagsCleaned = []

    if (genres && Array.isArray(genres)) {
      genresCleaned = [...new Set(genres.filter((g) => g.type == 'genre').map((g) => g.name))]
      tagsCleaned = [...new Set(genres.filter((g) => g.type == 'tag').map((g) => g.name))]
    }

    return {
      title,
      subtitle: subtitle || null,
      author: authors ? authors.map(({ name }) => name).join(', ') : null,
      narrator: narrators ? narrators.map(({ name }) => name).join(', ') : null,
      publisher: publisherName,
      publishedYear: releaseDate ? releaseDate.split('-')[0] : null,
      description: summary || null,
      cover: image,
      asin,
      isbn,
      genres: genresCleaned.length ? genresCleaned : null,
      tags: tagsCleaned.length ? tagsCleaned : null,
      series: series.length ? series : null,
      language: language ? language.charAt(0).toUpperCase() + language.slice(1) : null,
      duration: runtimeLengthMin && !isNaN(runtimeLengthMin) ? Number(runtimeLengthMin) : 0,
      region: item.region || null,
      rating: item.rating || null,
      abridged: formatType === 'abridged',
      explicit: !!item.isAdult
    }
  }

  /**
   *
   * @param {string} asin
   * @param {string} region
   * @param {number} [timeout] response timeout in ms
   * @returns {Promise<Object>}
   */
  asinSearch(asin, region, timeout = this.#responseTimeout) {
    if (!asin) return null
    if (!timeout || isNaN(timeout)) timeout = this.#responseTimeout

    asin = encodeURIComponent(asin.toUpperCase())
    var regionQuery = region ? `?region=${region}` : ''
    var url = `https://api.audnex.us/books/${asin}${regionQuery}`
    Logger.debug(`[Audible] ASIN url: ${url}`)
    return axios
      .get(url, {
        timeout
      })
      .then((res) => {
        if (!res?.data?.asin) return null
        return res.data
      })
      .catch((error) => {
        Logger.error('[Audible] ASIN search error', error.message)
        return null
      })
  }

  /**
   * Fork: an ASIN lookup that tells "not in this region" apart from a failed request.
   *
   * @param {string} asin
   * @param {string} region - us, uk, ...
   * @param {number} [timeout] response timeout in ms
   * @returns {Promise<{status: 'found'|'not-found'|'error', item: Object|null}>} item: the raw audnexus book
   */
  async asinLookup(asin, region, timeout = this.#responseTimeout) {
    if (!asin || !isValidASIN(String(asin).toUpperCase())) return { status: 'not-found', item: null }
    if (!timeout || isNaN(timeout)) timeout = this.#responseTimeout
    const url = `https://api.audnex.us/books/${encodeURIComponent(String(asin).toUpperCase())}${region ? `?region=${encodeURIComponent(region)}` : ''}`
    try {
      const res = await axios.get(url, { timeout })
      return res?.data?.asin ? { status: 'found', item: res.data } : { status: 'not-found', item: null }
    } catch (error) {
      const status = error?.response?.status
      // audnexus: 404 REGION_UNAVAILABLE / not found, 400 for an ASIN it does not accept
      if (status === 404 || status === 400) return { status: 'not-found', item: null }
      Logger.warn(`[Audible] ASIN lookup ${asin}/${region || 'us'} failed: ${error.message}`)
      return { status: 'error', item: null }
    }
  }

  /**
   * Fork: look an ASIN up in the preferred regions first, then in every other Audible region. Rips from another
   * Audible store carry that store's ASIN, which the library's region does not know.
   *
   * @param {string} asin
   * @param {string[]} preferred - regions to try first, in order (the library's, then the one the file names)
   * @param {number} [timeout]
   * @returns {Promise<{region: string|null, item: Object|null, tried: {region: string, status: string}[]}>}
   */
  async findAsinInRegions(asin, preferred = [], timeout = this.#responseTimeout) {
    const regions = [...new Set([...preferred.filter((r) => this.regionMap[r]), ...Object.keys(this.regionMap)])]
    const tried = []
    // the first preferred region alone (the usual case finds it there), the rest at once
    const [first, ...rest] = regions
    const firstResult = await this.asinLookup(asin, first, timeout)
    tried.push({ region: first, status: firstResult.status })
    if (firstResult.item) return { region: first, item: firstResult.item, tried }
    const results = await Promise.all(rest.map((r) => this.asinLookup(asin, r, timeout)))
    let found = null
    rest.forEach((r, i) => {
      tried.push({ region: r, status: results[i].status })
      if (!found && results[i].item) found = { region: r, item: results[i].item }
    })
    return { region: found?.region || null, item: found?.item || null, tried }
  }

  /**
   *
   * @param {string} title
   * @param {string} author
   * @param {string} asin
   * @param {string} region
   * @param {number} [timeout] response timeout in ms
   * @returns {Promise<Object[]>}
   */
  async search(title, author, asin, region, timeout = this.#responseTimeout) {
    if (region && !this.regionMap[region]) {
      Logger.error(`[Audible] search: Invalid region ${region}`)
      region = ''
    }
    if (!timeout || isNaN(timeout)) timeout = this.#responseTimeout

    let items = []
    if (asin && isValidASIN(asin.toUpperCase())) {
      const item = await this.asinSearch(asin, region, timeout)
      if (item) items.push(item)
    }

    if (!items.length && isValidASIN(title.toUpperCase())) {
      const item = await this.asinSearch(title, region, timeout)
      if (item) items.push(item)
    }

    // Fork: an ASIN from another Audible store (a rip from audible.in, .co.uk, ...) is not found in the library's
    // region; look for it in the other regions before falling back to a title search for the ASIN text
    const asinQuery = [asin, title].find((v) => typeof v === 'string' && isValidASIN(v.toUpperCase()))
    if (!items.length && asinQuery) {
      const found = await this.findAsinInRegions(asinQuery, [region || 'us'], timeout)
      if (found.item) {
        Logger.info(`[Audible] ASIN ${asinQuery} is not in region "${region || 'us'}", found in "${found.region}"`)
        items.push({ ...found.item, region: found.item.region || found.region })
      }
    }

    if (!items.length) {
      const queryObj = { title: title }
      if (author) queryObj.author = author
      items = await this.productSearch(queryObj, region, timeout)
    }
    return items.filter(Boolean).map((item) => this.cleanResult(item)) || []
  }

  /**
   * Catalog search, each product looked up on audnexus.
   *
   * @param {Object} query - title/author or keywords
   * @param {string} region
   * @param {number} timeout
   * @returns {Promise<Object[]>} raw audnexus books
   */
  productSearch(query, region, timeout = this.#responseTimeout) {
    const queryString = new URLSearchParams({ num_results: '10', products_sort_by: 'Relevance', ...query }).toString()
    const tld = region ? this.regionMap[region] : '.com'
    const url = `https://api.audible${tld}/1.0/catalog/products?${queryString}`
    Logger.debug(`[Audible] Search url: ${url}`)
    return axios
      .get(url, {
        timeout
      })
      .then((res) => {
        if (!res?.data?.products) return []
        return Promise.all(res.data.products.map((result) => this.asinSearch(result.asin, region, timeout)))
      })
      .catch((error) => {
        Logger.error('[Audible] query search error', error.message)
        return []
      })
  }

  /**
   * Fork (auto pipeline): a keyword search ("title author"). Unlike the title search, Audible's keyword search finds
   * a book whose title is misspelled in the tags ("The Posession of Alba Diaz").
   *
   * @param {string} keywords
   * @param {string} region
   * @param {number} [timeout]
   * @returns {Promise<Object[]>} cleaned results
   */
  async searchKeywords(keywords, region, timeout = this.#responseTimeout) {
    if (region && !this.regionMap[region]) {
      Logger.error(`[Audible] searchKeywords: Invalid region ${region}`)
      region = ''
    }
    if (typeof keywords !== 'string' || !keywords.trim()) return []
    if (!timeout || isNaN(timeout)) timeout = this.#responseTimeout
    const items = await this.productSearch({ keywords: keywords.trim().substring(0, 500) }, region, timeout)
    return items.filter(Boolean).map((item) => this.cleanResult(item))
  }
}

module.exports = Audible
