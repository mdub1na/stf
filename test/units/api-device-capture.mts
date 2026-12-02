import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import Bluebird from 'bluebird'
import sinon from 'sinon'
import type {Response} from 'express'
import type {DeviceDocument} from '../../lib/types/stf.js'
import type {AddUserDeviceBody, ApiRequest} from '../../lib/types/units-api.js'
import wire from '../../lib/wire/index.js'
import wireutil from '../../lib/wire/util.js'
import {importFresh, mockModule} from '../helpers/module-mock.mts'

const unlockDevice = sinon.spy()
const lockedSerial = sinon.spy()
let deviceOverrides: Partial<DeviceDocument> = {}
const restoreDb = mockModule(new URL('../../lib/db/api.js', import.meta.url), {
  default: {hasDeviceAutomationRelease: () => Promise.resolve(false)}
})
const restoreAdb = mockModule(new URL('../../lib/util/adbutil.js', import.meta.url), {
  default: () => ({})
})
const restoreLocks = mockModule(new URL('../../lib/util/lockutil.js', import.meta.url), {
  default: {
    lockGenericDevice(req: ApiRequest<AddUserDeviceBody>, _res: unknown, lock: any) {
      lockedSerial(req.body.serial, req.user.groups.subscribed)
      lock.device = {serial: 'device', channel: 'runtime-one', present: true, ready: true
        , platform: 'Android', status: wire.DeviceStatus.ONLINE, owner: null, ...deviceOverrides}
      return Bluebird.resolve(true)
    }
    , unlockDevice
  }
})
let controller: typeof import('../../lib/units/api/controllers/user.js')
try {
  controller = await importFresh(
    new URL('../../lib/units/api/controllers/user.js', import.meta.url)
  )
}
finally {
  restoreLocks()
  restoreAdb()
  restoreDb()
}

function fixture(leaseId: string | null = 'new-lease', overrides: Partial<DeviceDocument> = {}) {
  unlockDevice.resetHistory()
  lockedSerial.resetHistory()
  deviceOverrides = overrides
  const channelRouter = new EventEmitter()
  const push = {send: sinon.spy()}
  const req = {body: {serial: 'device', timeout: 42000, ...(leaseId ? {leaseId} : {})}
    , swagger: {params: {serial: {value: 'device'}}}
    , user: {email: 'runner@example.test', name: 'Runner', group: 'runner-group'
      , privilege: 'user', groups: {subscribed: ['visible-group']}}
    , options: {channelRouter, push, automationLeaseAccounts: ['runner@example.test']}}
  let body: any = null
  let status = 200
  const response = Object.assign(new EventEmitter(), {
    status(code: number) {
      status = code
      return this
    }
  , json(value: unknown) {
      body = JSON.parse(JSON.stringify(value))
      return this
    }
  })
  function joined(id: string | null, reservationId: string, usage: string | null = 'automation'
  , group = req.user.group) {
    channelRouter.emit(wireutil.global, Buffer.from(wireutil.global), wireutil.envelope(
      new wire.JoinGroupMessage('device', {
        email: req.user.email, name: req.user.name, group, reservationId
      }, usage, id)
    ))
  }
  return {req, response, channelRouter, push, joined, body: () => body, status: () => status
    , capture: () => controller.addUserDevice(req as unknown as ApiRequest<AddUserDeviceBody>,
      response as unknown as Response)
    , reserveAdb: () => controller.reserveAdbDevice(req as unknown as ApiRequest,
      response as unknown as Response)}
}

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); ++i) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.ok(check(), 'Expected request to progress')
}

describe('device capture acknowledgment API', function() {
  it('returns reservation identity for legacy capture without adding a lease', async function() {
    const f = fixture(null)
    f.capture()
    await until(() => f.push.send.calledOnce)
    const [channel, bytes] = f.push.send.firstCall.args[0]
    assert.equal(channel, 'runtime-one')
    const envelope = wire.Envelope.decode(bytes)
    assert.equal(wire.GroupMessage.decode(envelope.message).leaseId, null)
    f.joined('older-managed-lease', 'old-reservation')
    assert.equal(f.body(), null, 'A managed capture cannot acknowledge a legacy request')
    f.joined(null, 'legacy-provider-reservation')
    assert.deepEqual(f.body(), {success: true, description: 'Device successfully added'
      , owner: {email: 'runner@example.test', name: 'Runner', group: 'runner-group'
        , reservationId: 'legacy-provider-reservation'}
      , deviceChannel: 'runtime-one'})
    assert.equal(f.channelRouter.listenerCount(wireutil.global), 0)
    assert.equal(unlockDevice.callCount, 1)
  })

  it('returns the provider reservation and exact lease after acknowledgment', async function() {
    const f = fixture()
    f.capture()
    await until(() => f.push.send.calledOnce)
    const [channel, bytes] = f.push.send.firstCall.args[0]
    assert.equal(channel, 'runtime-one')
    const envelope = wire.Envelope.decode(bytes)
    const message = wire.GroupMessage.decode(envelope.message)
    assert.equal(message.leaseId, 'new-lease')
    assert.equal(message.timeout, 42000, 'Direct capture has a bounded lease without renewal')
    assert.equal(f.body(), null)
    f.joined('old-lease', 'old-reservation')
    assert.equal(f.body(), null, 'An older same-account capture must not acknowledge this request')
    f.joined('new-lease', 'provider-reservation')
    assert.deepEqual(f.body(), {success: true, description: 'Device successfully added'
      , owner: {email: 'runner@example.test', name: 'Runner', group: 'runner-group'
        , reservationId: 'provider-reservation'}
      , deviceChannel: 'runtime-one', leaseId: 'new-lease'})
    assert.equal(f.channelRouter.listenerCount(wireutil.global), 0)
    assert.equal(unlockDevice.callCount, 1)
  })

  it('reserves a normal Android group for ADB using the serial in the route', async function() {
    const f = fixture()
    f.req.body.serial = 'ignored-body-value'
    f.reserveAdb()
    await until(() => f.push.send.calledOnce)
    assert.deepEqual(lockedSerial.firstCall.args, ['device', ['visible-group']])
    const [channel, bytes] = f.push.send.firstCall.args[0]
    assert.equal(channel, 'runtime-one')
    const message = wire.GroupMessage.decode(wire.Envelope.decode(bytes).message)
    assert.equal(message.usage, 'adb')
    assert.equal(message.leaseId, null)
    assert.equal(message.timeout, null)
    assert.equal(message.requirements.length, 1)
    assert.equal(message.requirements[0]?.name, 'serial')
    assert.equal(message.requirements[0]?.value, 'device')

    f.joined(null, 'manual-reservation', null)
    assert.equal(f.body(), null)
    f.joined(null, 'automation-reservation')
    assert.equal(f.body(), null)
    f.joined(null, 'foreign-group-reservation', 'adb', 'other-group')
    assert.equal(f.body(), null)
    f.joined(null, 'adb-reservation', 'adb')
    assert.deepEqual(f.body(), {success: true, description: 'Device successfully added'
      , owner: {email: 'runner@example.test', name: 'Runner', group: 'runner-group'
        , reservationId: 'adb-reservation'}
      , deviceChannel: 'runtime-one'})
    assert.equal(f.channelRouter.listenerCount(wireutil.global), 0)
    assert.equal(unlockDevice.callCount, 1)
  })

  const unavailable: Array<[string, Partial<DeviceDocument>]> = [
    ['an absent device', {present: false}]
    , ['a device still preparing', {ready: false}]
    , ['an offline device', {status: wire.DeviceStatus.OFFLINE}]
    , ['an unauthorized device', {status: wire.DeviceStatus.UNAUTHORIZED}]
    , ['an iOS device', {platform: 'iOS'}]
    , ['a device with an owner', {
      owner: {email: 'other@example.test', name: 'Other', group: 'other-group'}
    }]
    , ['a device with an automation lease', {automationLeaseId: 'managed-lease'}]
    , ['a device still held for its last owner', {
      group: {id: 'group'} as DeviceDocument['group']
      , restoreOwner: {email: 'last@example.test', usage: null, expiresAt: Number.MAX_SAFE_INTEGER}
    }]
  ]
  for (const [reason, overrides] of unavailable) {
    it(`does not dispatch ADB reservations for ${reason}`, async function() {
      const f = fixture(null, overrides)
      await f.reserveAdb()
      assert.equal(f.status(), 403)
      assert.equal(f.push.send.callCount, 0)
      assert.equal(unlockDevice.callCount, 1)
    })
  }
})
