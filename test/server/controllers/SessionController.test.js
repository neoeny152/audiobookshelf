const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SessionController = require('../../../server/controllers/SessionController')
const Logger = require('../../../server/Logger')

function fakeRes() {
  const res = {}
  res.sendStatus = sinon.spy(() => res)
  return res
}

describe('SessionController - middleware', () => {
  const session = { id: 'sess1', userId: 'owner' }

  beforeEach(() => {
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(Database, 'getPlaybackSession').callsFake(async (id) => (id === session.id ? session : null))
  })

  afterEach(() => {
    sinon.restore()
  })

  const req = (user) => ({ method: 'DELETE', params: { id: 'sess1' }, user: { username: user.id, canDelete: true, canUpdate: false, isAdminOrUp: false, ...user } })

  it("rejects deleting another user's session with delete permission", async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await SessionController.middleware(req({ id: 'other' }), res, next)
    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(next.called).to.be.false
  })

  it('allows deleting your own session', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await SessionController.middleware(req({ id: 'owner' }), res, next)
    expect(next.calledOnce).to.be.true
  })

  it("allows admins to delete another user's session", async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await SessionController.middleware(req({ id: 'admin', isAdminOrUp: true }), res, next)
    expect(next.calledOnce).to.be.true
  })

  it('still requires delete permission for your own session', async () => {
    const res = fakeRes()
    const next = sinon.spy()
    await SessionController.middleware(req({ id: 'owner', canDelete: false }), res, next)
    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(next.called).to.be.false
  })
})
