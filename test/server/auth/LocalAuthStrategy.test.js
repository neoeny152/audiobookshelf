const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

// Database → Auth → LocalAuthStrategy circular require can leave LocalAuthStrategy with a partial Database reference; reload before each test
function loadLocalAuthStrategy() {
  delete require.cache[require.resolve('../../../server/auth/LocalAuthStrategy')]
  return require('../../../server/auth/LocalAuthStrategy')
}

describe('LocalAuthStrategy', () => {
  let strategy

  beforeEach(() => {
    const LocalAuthStrategy = loadLocalAuthStrategy()
    strategy = new LocalAuthStrategy().getStrategy()
    strategy.fail = sinon.spy()
    strategy.error = sinon.spy()
    strategy.success = sinon.spy()
  })

  afterEach(() => {
    sinon.restore()
  })

  it('rejects non-string credentials', () => {
    strategy.authenticate({ body: { username: 1, password: 'x' } })
    strategy.authenticate({ body: { username: 'root', password: 123 } })

    expect(strategy.fail.callCount).to.equal(2)
    expect(strategy.fail.alwaysCalledWith(sinon.match.any, 400)).to.be.true
  })

  it('passes errors from verifying credentials to passport', async () => {
    sinon.stub(Logger, 'error')
    const error = new Error('db error')
    sinon.stub(Database, 'userModel').get(() => ({ getUserByUsername: sinon.stub().rejects(error) }))

    strategy.authenticate({ body: { username: 'root', password: 'x' } })
    await new Promise((resolve) => setImmediate(resolve))

    expect(strategy.error.calledOnceWith(error)).to.be.true
  })
})
