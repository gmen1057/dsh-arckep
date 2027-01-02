import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { DEVICE_KEY, MCP_AUTH } from '../lib/api.js'
import { BACKUP_URL, BASE_URL, parseCatalog, profile } from '../lib/catalog.js'
import { json, OTHER_KEY } from './helpers.mjs'
import { CLAUDE, FLASH, fixture, MODELS, PROFILE } from './device-fixture.mjs'

const call = { provider: 'arckep', model: CLAUDE.id, sessionId: 'shared' }
const transfer = (ctx, request) => {
  const headers = new Headers()
  return ctx.waterfall('llm-pi-ai/request-headers', { baseURL: BASE_URL, ...request }, headers, () => headers)
}
const stream = (ctx, options, next) => ctx.waterfall('llm/stream', options, next)

test('catalog retains Claude, forwards published output limits, maps only accepted levels, honors vision, omits unknown output limit', () => {
  const helium = {
    ...CLAUDE, id: 'google-ai-studio/gemini-helium', name: 'Gemini Helium',
    context_window: 1_048_576, max_output_tokens: 65_536,
    reasoning_efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  }
  const qwen4 = {
    ...CLAUDE, id: 'qwen/qwen4-max', name: 'Qwen 4 Max',
    context_window: 1_000_000, max_output_tokens: 262_144,
    reasoning_efforts: ['none', 'low', 'high', 'xhigh'],
  }
  const data = [...MODELS.data, helium, qwen4, { ...CLAUDE, id: 'anthropic/claude-opus-5', reasoning_efforts: null },
    { ...FLASH, id: 'future/one', reasoning_efforts: ['none', 'future'] }, CLAUDE, { ...FLASH, id: 'invalid id' }]
  const parsed = parseCatalog({ data })
  const provider = profile(parsed)
  assert.equal(provider.models.length, 6)
  assert.deepEqual(provider.retryPolicy, { mode: 'normal', maxRetries: 0 })
  assert.equal(provider.streamIdleTimeoutMs, 1620000)
  assert.equal(provider.timeoutMs, 1620000)
  assert.equal(provider.baseURL, 'https://arckep.ru/api/v1')
  assert.equal(provider.apiKeyEnv, DEVICE_KEY)
  assert.equal(provider.api, 'openai-completions')
  assert.equal(provider.reasoning, undefined)
  const [claude, flash, gemini, qwen, noEffort, unknown] = provider.models
  assert.deepEqual(claude.reasoningEfforts, { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' })
  assert.equal(claude.contextWindow, 1_000_000)
  assert.equal(parsed[0].maxTokens, 128_000)
  assert.equal(claude.maxTokens, 128_000)
  assert.deepEqual(claude.input, ['text', 'image'])
  assert.equal(flash.maxTokens, undefined)
  assert.deepEqual(flash.input, ['text'])
  assert.deepEqual(flash.reasoningEfforts, { minimal: 'minimal', low: 'low', high: 'high' })
  assert.equal(gemini.maxTokens, 65_536)
  assert.equal(qwen.maxTokens, 262_144)
  assert.equal(noEffort.reasoningEfforts, false)
  assert.equal(unknown.reasoningEfforts, false)
  assert.equal(parsed[1].price.input_night, '19.875')
  assert.equal(flash.price, undefined)
  assert.throws(() => parseCatalog({ data: [{}] }), /bad_response/)
})

for (const [description, options, expected] of [
  ['stock empty Web profile', {}, FLASH.id],
  ['blank selection', { selection: {} }, FLASH.id],
  ['blank selection with a signed-in account', { selection: {}, signedIn: 'account' }, undefined],
  ['DeepSeek account', { signedIn: 'account' }, 'deepseek-flash'],
  ['native key', { signedIn: 'api-key' }, 'deepseek-flash'],
  ['unknown auth', { noAuth: true }, 'deepseek-flash'],
  ['unresolved account route', { unresolved: true }, 'deepseek-flash'],
  ['custom effort', { selection: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } }, 'deepseek-flash'],
  ['Flash missing', { routes: { '/api/v1/models': () => json(200, { data: [CLAUDE] }) } }, 'deepseek-flash'],
  ['another provider', { foreign: ['custom'] }, 'deepseek-flash'],
  ['other selection', { selection: { provider: 'custom', model: 'chosen' } }, 'chosen'],
]) test('preserves selection when needed, ' + description, async t => {
  const f = await fixture(t, options)
  const original = f.selection()
  const view = await f.run('connect')
  assert.equal(view.account.chat, true)
  assert.deepEqual(f.selection(), expected === FLASH.id ? { provider: 'arckep', model: FLASH.id } : original)
  assert.equal(view.account.selected, expected === FLASH.id ? FLASH.id : null)
  await f.run('select', { model: 'not-listed' })
  assert.equal(f.selection().model, expected)
  await f.run('select', { model: CLAUDE.id })
  assert.deepEqual(f.selection(), { provider: 'arckep', model: CLAUDE.id })
  assert.ok(!f.calls.some(c => c.path.includes('completions')))
})

test('a successful backup read routes only the next chat, never a retry of an old step', async t => {
  const f = await fixture(t)
  await f.run('connect')
  const agent = { session: { id: call.sessionId } }
  const options = { ...call, signal: new AbortController().signal }
  const prep = step => f.ctx.waterfall('agent/pre-step', {
    agent, modelSelection: call, signal: options.signal, turn: 1, step,
  }, () => true)
  async function send(baseURL) {
    return Array.fromAsync(stream(f.ctx, options, async function* () {
      const id = transfer(f.ctx, { ...options, baseURL }).get('Idempotency-Key')
      yield { type: 'finish', reason: { kind: 'stop' }, id }
    }))
  }
  await prep(1)
  const old = await send(BASE_URL)
  f.routes['/api/v1/dsh/device'] = ({ url }) => url.host === 'media.arckep.ru' ? json(200, PROFILE) : json(502, {})
  await f.run('check')
  assert.equal(f.providers.get('arckep').baseURL, BACKUP_URL)
  assert.equal(f.tools.get('arckep_media').url, BASE_URL + '/mcp')
  await prep(1)
  await assert.rejects(send(BACKUP_URL), /connection changed/)
  await prep(2)
  const current = await send(BACKUP_URL)
  assert.notEqual(current[0].id, old[0].id)
  f.routes['/api/v1/dsh/device'] = ({ url }) => url.host === 'arckep.ru' ? json(200, PROFILE) : json(502, {})
  await f.run('check')
  assert.equal(f.providers.get('arckep').baseURL, BASE_URL)
  await assert.rejects(send(BASE_URL), /connection changed/)
})

test('name conflict does not replace another provider, still refreshes balance', async t => {
  const f = await fixture(t, { foreign: ['arckep'] })
  const view = await f.run('connect')
  assert.ok(view.account.failures.includes('route_taken'))
  assert.equal(f.providers.size, 0)
  assert.equal(f.tools.size, 0)
  assert.equal((await f.account.getState()).balance.rub, '150.00')
  assert.equal(transfer(f.ctx, call).has('Idempotency-Key'), false)
})

test('cached models survive a transient error, update atomically, then disappear on explicit denial', async t => {
  const f = await fixture(t)
  await f.run('connect')
  const before = f.providers.get('arckep')
  f.routes['/api/v1/models'] = () => json(502, {})
  const stale = await f.account.getState({ force: true })
  assert.equal(stale.device.catalogError, true)
  assert.equal(f.providers.get('arckep'), before)
  assert.equal(f.calls.at(-1).url, 'https://media.arckep.ru/api/v1/models?type=chat')
  assert.equal(before.baseURL, BASE_URL)
  f.routes['/api/v1/models'] = () => json(200, { data: [CLAUDE] })
  await f.account.getState({ force: true })
  assert.equal(f.providers.get('arckep').models.length, 1)
  assert.deepEqual(f.events, ['arckep', 'arckep'])
  f.routes['/api/v1/models'] = () => json(403, {})
  await f.account.getState({ force: true })
  assert.equal(f.providers.size, 0)
  assert.equal(f.tools.size, 0)
})

test('MCP uses only device templates and checks the captured agent step even in programs', async t => {
  const f = await fixture(t)
  await f.run('connect')
  assert.equal(f.guards.length, 1)
  const guard = f.guards[0]
  assert.equal(f.tools.has('arckep_search'), false)
  for (const kind of ['media']) {
    const server = f.tools.get('arckep_' + kind)
    assert.equal(server.url, 'https://arckep.ru/api/v1/mcp')
    assert.deepEqual(server.headers, { Authorization: MCP_AUTH, 'X-Arckep-Profile': 'dsh-' + kind })
    assert.equal(server.headers.Authorization, 'Bearer ${credential:ARCKEP_DSH_DEVICE_KEY}')
    assert.equal(server.toolLoading, 'on-demand')
    assert.equal(server.toolCallTimeoutMs, 360000)
  }
  const media = { agent: {}, name: 'mcp__arckep_media__create_image', parent: {}, arguments: {} }
  const step = provider => f.ctx.waterfall('agent/pre-step', { agent: media.agent, modelSelection: { ...call, provider } }, () => true)
  media.arguments = { idempotency_key: 'unique-order-1' }
  assert.ok(guard(media), 'unknown route')
  step('other')
  assert.ok(guard(media))
  assert.equal(guard({ ...media, name: 'web_search' }), undefined)
  step('arckep')
  media.arguments = {}
  assert.ok(guard(media), 'a media order must have an idempotency key')
  media.arguments = { idempotency_key: 'unique-order-1' }
  assert.equal(guard(media), undefined)
  await f.run('media')
  assert.equal(f.tools.has('arckep_media'), false)
  assert.ok(guard(media), 'a call previously loaded in the same session fails')
  await f.run('media')
  assert.equal(guard(media), undefined)
  f.routes['/api/v1/dsh/device'] = () => json(200, { ...PROFILE, search: false })
  await f.run('check')
  assert.equal(f.tools.has('arckep_search'), false)
  assert.equal(guard(media), undefined)
  await assert.rejects(f.run('search'))
  assert.equal(f.tools.has('arckep_search'), false)
})

test('a media MCP conflict leaves chat available and never registers a second search tool', async t => {
  const f = await fixture(t, { conflict: 'arckep_media' })
  const state = await f.run('connect')
  assert.deepEqual(state.account.failures, ['media'])
  assert.equal(f.tools.has('arckep_search'), false)
  assert.equal(f.providers.size, 1)
})

test('two simultaneous agents, identical prompts and a side request do not share IDs', async t => {
  const f = await fixture(t)
  await f.run('connect')
  const run = async purpose => {
    const request = { ...call, purpose, messages: [{ role: 'user', content: 'same' }] }
    let id
    const output = stream(f.ctx, request, async function* () {
      await tick()
      id = transfer(f.ctx, request).get('Idempotency-Key')
      assert.match(id, /^[a-zA-Z0-9._:-]{8,128}$/)
      await tick()
      assert.equal(transfer(f.ctx, request).get('Idempotency-Key'), id)
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await Array.fromAsync(output)
    return id
  }
  const ids = await Promise.all([run(), run(), run('compact')])
  assert.equal(new Set(ids).size, 3)
  assert.deepEqual(f.account.source.snapshot().account.unknown, [])
  assert.equal(transfer(f.ctx, { ...call, provider: 'other' }).has('Idempotency-Key'), false)
  assert.throws(() => transfer(f.ctx, call), /connection changed/)
})

test('tool-call continuation preserves synthetic Claude history and independent step IDs', async t => {
  const f = await fixture(t, { web: { search: 'deepseek-search-api' } })
  await f.run('connect')
  const ids = new Set()
  const messages = [{ role: 'user', content: 'two tools' }]
  const agent = {}
  for (const step of ['web_search', 'web_fetch', null]) {
    const options = { ...call, messages, tools: step ? [{ name: step }] : [] }
    const original = structuredClone(options)
    await f.ctx.waterfall('agent/pre-step', { agent, modelSelection: call }, () => true)
    const events = await Array.fromAsync(stream(f.ctx, options, async function* () {
      ids.add(transfer(f.ctx, options).get('Idempotency-Key'))
      yield { type: 'finish', reason: { kind: step ? 'tool_calls' : 'stop' } }
    }))
    assert.deepEqual(options, original)
    assert.equal(events.length, 1)
    if (step) {
      const name = options.tools[0].name
      assert.equal(f.guards[0]({ agent, name, arguments: { idempotency_key: step + '_id' } }), undefined)
      messages.push({ role: 'assistant', tool_calls: [{ id: step, function: { name } }] })
      messages.push({ role: 'tool', tool_call_id: step, content: 'result' })
    }
  }
  assert.equal(ids.size, 3)
})

for (const partial of [false, true]) test('lost stream yields a recovery ID and no automatic resend, partial=' + partial, async t => {
  const f = await fixture(t)
  await f.run('connect')
  let attempts = 0
  let id
  const output = stream(f.ctx, call, async function* () {
    attempts++
    id = transfer(f.ctx, call).get('Idempotency-Key')
    if (partial) yield { type: 'text', text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error' } }
  })
  await Array.fromAsync(output)
  assert.equal(attempts, 1)
  assert.equal((await f.account.getState()).device.unknown[0].id, id)
  f.routes['/api/v1/dsh/operations/' + id] = () => json(200, { status: 'completed', text: 'retrieved text', key: OTHER_KEY })
  const recovery = await f.account.command({ action: 'recover', id })
  assert.deepEqual(recovery, { status: 'completed', text: 'retrieved text' })
  assert.equal(f.calls.at(-1).init.method, 'GET')
  assert.equal(f.calls.at(-1).init.headers.authorization, 'Bearer ' + OTHER_KEY)
  assert.doesNotMatch(JSON.stringify(await f.account.getState()), /retrieved text/)
  await assert.rejects(f.account.command({ action: 'recover', id: '../../bad' }), /invalid_operation/)
})

test('pre-stream 4xx rejection does not record an unknown operation, while 5xx or mid-stream failure still does', async t => {
  const f = await fixture(t)
  await f.run('connect')
  for (const status of [400, 402, 403, 422]) {
    await Array.fromAsync(stream(f.ctx, call, async function* () {
      transfer(f.ctx, call)
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status } } }
    }))
  }
  assert.deepEqual(f.account.source.snapshot().account.unknown, [])
  let midStreamId
  await Array.fromAsync(stream(f.ctx, call, async function* () {
    midStreamId = transfer(f.ctx, call).get('Idempotency-Key')
    yield { type: 'text-delta', index: 0, text: 'hi' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400 } } }
  }))
  let serverErrId
  await Array.fromAsync(stream(f.ctx, call, async function* () {
    serverErrId = transfer(f.ctx, call).get('Idempotency-Key')
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 500 } } }
  }))
  assert.deepEqual(f.account.source.snapshot().account.unknown.map(u => u.id), [serverErrId, midStreamId])
})

test('forced repeated attempts of the same failed step reuse its ID, next step does not', async t => {
  const f = await fixture(t)
  await f.run('connect')
  const signal = new AbortController().signal
  const agent = { session: { id: call.sessionId } }
  const begin = step => f.ctx.waterfall('agent/pre-step', { agent, signal, step, turn: 1, modelSelection: call }, () => true)
  const attempt = async purpose => {
    const request = { ...call, signal, purpose }
    let id
    await Array.fromAsync(stream(f.ctx, request, async function* () {
      id = transfer(f.ctx, request).get('Idempotency-Key')
      yield { type: 'finish', reason: { kind: 'error' } }
    }))
    return id
  }
  await begin(1)
  const ids = new Set(await Promise.all(Array.from({ length: 32 }, () => attempt())))
  assert.equal(ids.size, 1)
  assert.equal(f.account.source.snapshot().account.unknown.length, 1)
  assert.equal(ids.has(await attempt('compact')), false)
  await begin(2)
  assert.equal(ids.has(await attempt()), false)
})

test('an off-origin header request is refused before SDK dispatch', async t => {
  const f = await fixture(t)
  await f.run('connect')
  const spoofed = stream(f.ctx, call, async function* () {
    transfer(f.ctx, { ...call, baseURL: 'https://evil.example' })
  })
  await assert.rejects(Array.fromAsync(spoofed), /connection changed/)
})
