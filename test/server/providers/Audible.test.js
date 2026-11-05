const Audible = require('../../../server/providers/Audible')
const { expect } = require('chai')
const sinon = require('sinon')

describe('Audible', () => {
  let audible;

  beforeEach(() => {
    audible = new Audible();
  });

  describe('cleanSeriesSequence', () => {
    it('should return an empty string if sequence is falsy', () => {
      const result = audible.cleanSeriesSequence('Series Name', null)
      expect(result).to.equal('')
    })

    it('should return the sequence as is if it does not contain a number', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'part a')
      expect(result).to.equal('part a')
    })

    it('should return the sequence as is if contains just a number', () => {
      const result = audible.cleanSeriesSequence('Series Name', '2')
      expect(result).to.equal('2')
    })

    it('should return the sequence as is if contains just a number with decimals', () => {
      const result = audible.cleanSeriesSequence('Series Name', '2.3')
      expect(result).to.equal('2.3')
    })

    it('should extract and return the first number from the sequence', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book 1')
      expect(result).to.equal('1')
    })

    it('should extract and return the number with decimals from the sequence', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book 1.5')
      expect(result).to.equal('1.5')
    })
    
    it('should extract and return the number even if it has no leading zero', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book .5')
      expect(result).to.equal('.5')
    })
  })

  describe('cleanResult', () => {
    const baseItem = {
      title: 'Some Book',
      formatType: 'unabridged'
    }

    it('should set explicit to true when isAdult is true', () => {
      const result = audible.cleanResult({ ...baseItem, isAdult: true })
      expect(result.explicit).to.equal(true)
    })

    it('should set explicit to false when isAdult is false', () => {
      const result = audible.cleanResult({ ...baseItem, isAdult: false })
      expect(result.explicit).to.equal(false)
    })

    it('should set explicit to false when isAdult is not present', () => {
      const result = audible.cleanResult({ ...baseItem })
      expect(result.explicit).to.equal(false)
    })
  })

  describe('ASIN lookups in other regions (fork)', () => {
    const axios = require('axios').default
    const Logger = require('../../../server/Logger')
    const INDIA = 'B0FXBPKBY7'
    let get

    /** audnexus: the ASIN exists only in `regions`; `failing` regions answer 503 */
    function fakeAudnexus({ regions = ['in'], failing = [] } = {}) {
      get = sinon.stub(axios, 'get').callsFake(async (url) => {
        const u = new URL(url)
        const region = u.searchParams.get('region') || 'us'
        if (u.hostname === 'api.audible.com') return { data: { products: [] } }
        if (failing.includes(region)) throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } })
        if (!regions.includes(region)) throw Object.assign(new Error('Not Found'), { response: { status: 404 } })
        return { data: { asin: INDIA, title: 'The Knave and the Moon', authors: [{ name: 'Rachel Gillig' }], runtimeLengthMin: 737, region } }
      })
    }

    beforeEach(() => {
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'error')
      sinon.stub(Logger, 'debug')
    })
    afterEach(() => sinon.restore())

    it('asinLookup tells a region without the book from a failed request', async () => {
      fakeAudnexus({ regions: ['in'], failing: ['de'] })
      expect((await audible.asinLookup(INDIA, 'in')).status).to.equal('found')
      expect(await audible.asinLookup(INDIA, 'us')).to.deep.equal({ status: 'not-found', item: null })
      expect(await audible.asinLookup(INDIA, 'de')).to.deep.equal({ status: 'error', item: null })
      expect(await audible.asinLookup('not an asin', 'us')).to.deep.equal({ status: 'not-found', item: null })
    })

    it('findAsinInRegions tries the preferred region first, then all others', async () => {
      fakeAudnexus({ regions: ['in'] })
      const found = await audible.findAsinInRegions(INDIA, ['us', 'in'])
      expect(found.region).to.equal('in')
      expect(found.item.title).to.equal('The Knave and the Moon')
      expect(found.tried[0]).to.deep.equal({ region: 'us', status: 'not-found' })
      expect(found.tried.find((t) => t.region === 'in').status).to.equal('found')
      expect(found.tried).to.have.length(10)
    })

    it('findAsinInRegions stops at the first region when the book is there', async () => {
      fakeAudnexus({ regions: ['us', 'in'] })
      const found = await audible.findAsinInRegions(INDIA, ['us'])
      expect(found.region).to.equal('us')
      expect(get.callCount).to.equal(1)
    })

    it('findAsinInRegions reports a bogus ASIN as not found everywhere', async () => {
      fakeAudnexus({ regions: [] })
      const found = await audible.findAsinInRegions(INDIA, ['us'])
      expect(found).to.include({ region: null, item: null })
      expect(found.tried.every((t) => t.status === 'not-found')).to.equal(true)
    })

    it('search by ASIN finds a book from another store instead of nothing', async () => {
      fakeAudnexus({ regions: ['in'] })
      const results = await audible.search(INDIA, '', INDIA, '')
      expect(results).to.have.length(1)
      expect(results[0]).to.include({ asin: INDIA, title: 'The Knave and the Moon', region: 'in' })
    })
  })
})