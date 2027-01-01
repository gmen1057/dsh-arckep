import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createApiClient, DEVICE_KEY, KEY_NAME, MANAGE, ORIGIN } from '../lib/api.js'
import { registration } from '../lib/connector.js'
import { deviceRoute } from '../lib/routes.js'
import { json, KEY, OTHER_KEY } from './helpers.mjs'
import { CODE, fixture, FLOW, PROFILE, settled } from './device-fixture.mjs'

test('Host polls by secret, displays only a pinned URL and public code, then saves before activation', async t => {
  const f = await fixture(t)
  const { source } = f.account
  const views = []
  const card = registration(source)
  source.observe(() => views.push({ ...source.snapshot(), display: card.present(source.snapshot()) }))
  const states = ['pending', 'slow_down', 'approved']
  f.routes['/api/dsh/device/poll'] = () => json(200, { status: states.shift(), key: OTHER_KEY })
  let saved
  f.routes['/api/v1/dsh/activate'] = () => {
    saved = f.storage.get(DEVICE_KEY)
    return json(200, { ...PROFILE, device_code: CODE, key: OTHER_KEY })
  }
  const id = source.start('connect')
  assert.throws(() => source.start('connect'), /busy/)
  const { account, result } = await settled(source)
  assert.deepEqual(result, { id, kind: 'connect', outcome: 'succeeded' })
  assert.equal(saved, OTHER_KEY)
  assert.equal(f.storage.get(KEY_NAME), KEY)
  assert.deepEqual(f.intervals, [5000, 5000, 10000])
  assert.deepEqual(f.calls.map(c => c.init.method), ['POST', 'POST', 'POST', 'POST', 'POST', 'GET', 'GET', 'GET'])
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { name: 'DeepSeek Harness', protocol: 3 })
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { device_code: CODE })
  assert.equal(f.calls[1].init.headers.authorization, undefined)
  assert.equal(f.calls[4].init.body, undefined)
  assert.ok(f.calls.slice(4).every(c => c.init.headers.authorization === 'Bearer ' + OTHER_KEY))
  assert.ok(f.calls.every(c => c.init.redirect === 'manual' && c.url.startsWith(ORIGIN + '/api/')))
  assert.equal(f.calls[5].query, '?type=chat')
  assert.equal(f.calls[6].query, '?key_only=true')
  assert.match(f.calls.at(-1).query, /key_only=true/)
  const state = await f.account.getState()
  assert.equal(state.balance.rub, '150.00')
  assert.equal(account.profile.spent_rub, '100.50')
  assert.equal(account.profile.reserved_rub, '30.25')
  assert.doesNotMatch(JSON.stringify(card.present(source.snapshot())), /undefined|лимит|limit/i)
  assert.equal(views.find(v => v.operation?.code).operation.authorizationUrl, MANAGE + '?code=BCDF-1234')
  const rendered = JSON.stringify([views, state, card.copy, Array.from(f.providers), Array.from(f.tools)])
  for (const secret of [KEY, OTHER_KEY, CODE, 'evil.example']) assert.ok(!rendered.includes(secret))
  await assert.rejects(f.account.clearKey(), /read_only/)
  await assert.rejects(f.account.setKey(KEY), /read_only/)
})

test('stopping login cancels a pending poll and keeps the legacy widget', async t => {
  const f = await fixture(t, { pause: (_, __, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) })
  const { source } = f.account
  const id = source.start('connect')
  await tick()
  await source.cancel('wrong')
  assert.equal(source.snapshot().operation.phase, 'waiting')
  await source.cancel(id)
  assert.equal(source.snapshot().result.outcome, 'cancelled')
  assert.equal((await f.account.getState()).balance.rub, '150.00')
  assert.equal(f.providers.size, 0)
  assert.ok(f.calls.every(c => !c.path.endsWith('/poll') && !c.path.endsWith('/activate')))
  assert.equal(f.storage.get(KEY_NAME), KEY)
})

for (const [label, options, failure] of [
  ['denied', { routes: { '/api/dsh/device/poll': () => json(200, { status: 'denied' }) } }, 'denied'],
  ['local expiry', { routes: { '/api/dsh/device/start': () => json(200, { ...FLOW, expires_in: 4 }) } }, 'expired'],
  ['credential store failure', { writeFailure: true }, 'credentials'],
  ['credential store ignored write', { dropWrite: true }, 'credentials'],
  ['device supplied via environment', { env: true, connected: true }, 'read_only'],
  ['occupied credential slot', { connected: true }, 'already_connected'],
]) test(label + ' prevents activation and keeps the manual key unchanged', async t => {
  const f = await fixture(t, options)
  const { result } = await f.run('connect')
  assert.equal(result.failure, failure)
  assert.ok(!f.calls.some(c => c.path.endsWith('/activate')))
  assert.equal(f.storage.get(KEY_NAME), KEY)
  assert.equal(f.providers.size, 0)
  assert.equal(f.tools.size, 0)
})

for (const applied of [false, true]) test('a lost activation response recovers the same device, applied=' + applied, async t => {
  const f = await fixture(t)
  let attempts = 0
  f.routes['/api/v1/dsh/activate'] = () => ++attempts === 1 ? json(502, {}) : json(200, PROFILE)
  f.routes['/api/v1/dsh/device'] = () => applied ? json(200, PROFILE)
    : json(403, { detail: { error_code: 'DSH_ACTIVATION_REQUIRED' } })
  const { account } = await f.run('connect')
  assert.equal(account.profile.id, PROFILE.id)
  assert.equal(attempts, applied ? 1 : 2)
  assert.equal(f.calls.filter(c => c.path.endsWith('/poll')).length, 1)
  assert.equal(f.storage.get(DEVICE_KEY), OTHER_KEY)
})

test('an interactive switch waits for a background check', async t => {
  const f = await fixture(t)
  await f.run('connect')
  f.account.source.refresh()
  const result = await f.run('media')
  assert.equal(result.account.paused.media, true)
})

for (const offline of [false, true]) test('disconnect revokes this device only, offline=' + offline, async t => {
  const f = await fixture(t, { connected: true })
  await f.run('check')
  assert.equal(f.tools.size, 1)
  if (offline) f.routes['/api/v1/dsh/device'] = () => { throw new TypeError('lost') }
  const stop = f.run('disconnect')
  assert.equal(f.providers.size, 0)
  assert.equal(f.tools.size, 0)
  const { account } = await stop
  assert.equal(account.unconfirmed, offline)
  assert.equal(f.storage.has(DEVICE_KEY), false)
  assert.equal(f.storage.get(KEY_NAME), KEY)
  assert.equal(f.calls.filter(c => c.init.method === 'DELETE').length, 1)
  assert.equal(f.calls.at(-1).init.headers.authorization, 'Bearer ' + OTHER_KEY)
  const state = await f.account.getState()
  assert.equal(state.status, 'ok')
  assert.equal(state.device.profile, undefined)
  assert.equal(f.calls.at(-1).init.headers.authorization, 'Bearer ' + KEY)
})

test('a revoked device is withdrawn, including stale models and already loaded tools', async t => {
  const f = await fixture(t, { connected: true })
  await f.run('check')
  f.routes['/api/v1/dsh/device'] = () => json(401, {})
  const { account } = await f.run('check')
  assert.equal(account.error, 'unauthorized')
  assert.equal(f.providers.size, 0)
  assert.equal(f.tools.size, 0)
  assert.equal(f.storage.has(DEVICE_KEY), false)
  assert.equal(f.storage.get(KEY_NAME), KEY)
  assert.deepEqual((await f.account.getState()).device.models, [])
})

test('no write is followed across redirects or retried after unknown outcome', async () => {
  let attempts = 0
  const api = createApiClient({ fetchImpl: async () => {
    if (++attempts === 1) return new Response(null, { status: 307, headers: { location: 'https://other.example' } })
    throw new TypeError('network')
  } })
  await assert.rejects(api.activate(OTHER_KEY), /redirect/)
  await assert.rejects(api.revoke(OTHER_KEY), /network/)
  assert.equal(attempts, 2)
})

test('device route rejects cross-site, non-JSON and oversized requests before invoking the account', async () => {
  const route = deviceRoute({ command: () => assert.fail('forbidden') })
  for (const [headers, body, expected] of [
    [{ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, '{}', 403],
    [{ 'content-type': 'text/plain' }, '{}', 415],
    [{ 'content-type': 'application/json' }, 'x'.repeat(5000), 413],
  ]) {
    const response = await route.fetch(new Request('http://localhost' + route.path, { headers, body, method: 'POST' }))
    assert.equal(response.status, expected)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})
