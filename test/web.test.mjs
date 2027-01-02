import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, CLAUDE, FLASH, PROFILE } from './device-fixture.mjs'
import { json, OTHER_KEY } from './helpers.mjs'
import { BASE_URL } from '../lib/catalog.js'

function begin(f, selection, agent = { session: { id: 'chat' } }, step = 1) {
  const signal = new AbortController().signal
  f.ctx.waterfall('agent/pre-step', { agent, signal, modelSelection: selection, turn: 1, step }, () => {})
  const tool = (name, fn, callId = 'call-1') => f.ctx.waterfall('tools/execute', { agent, name, callId }, fn)
  const send = async (purpose, model = selection) => {
    const options = Object.freeze({ ...model, purpose, sessionId: agent.session.id, signal,
      tools: Object.freeze([Object.freeze({ name: 'web_search' }), Object.freeze({ name: 'shell' })]) })
    let mode
    await Array.fromAsync(f.ctx.waterfall('llm/stream', options, async function* () {
      const headers = new Headers()
      f.ctx.waterfall('llm-pi-ai/request-headers', { ...model, baseURL: BASE_URL }, headers, () => headers)
      mode = headers.get('X-Arckep-Search')
      yield { type: 'finish', reason: { kind: 'stop' } }
    }))
    assert.deepEqual(options.tools.map(t => t.name), ['web_search', 'shell'])
    return mode
  }
  return { agent, send, tool }
}

const claude = { provider: 'arckep', model: CLAUDE.id }
const query = { query: 'news', maxResults: 4, llmProvider: 'arckep' }
const page = { url: 'https://example.org/page' }

test('DSH Automatic uses native search only on primary model requests, an explicit choice replaces it', async t => {
  const f = await fixture(t, { routes: {
    '/api/v1/models': () => json(200, { data: [CLAUDE, { ...FLASH, web_search_mode: 'arckep' }] }),
  } })
  await f.run('connect')
  const { device } = await f.account.getState()
  assert.deepEqual(device.models.map(m => [m.id, m.nativeSearch]), [[CLAUDE.id, true], [FLASH.id, false]])
  assert.deepEqual(f.web.listProviders().search.map(p => p.id), ['arckep'])
  assert.deepEqual(f.web.listProviders().fetch.map(p => p.id), ['arckep'])
  assert.equal(f.tools.has('arckep_search'), false)
  const first = begin(f, claude)
  assert.equal(await first.send(), 'native')
  assert.equal(await first.send('compact'), null)
  assert.ok(f.guards[0]({ agent: first.agent, name: 'web_search' }))
  await assert.rejects(first.tool('web_search', () => f.web.search(query)))
  const unsupported = begin(f, { ...claude, model: FLASH.id })
  assert.equal(await unsupported.send(), 'none')
  assert.ok(f.guards[0]({ agent: unsupported.agent, name: 'web_search' }))
  assert.equal(await begin(f, { ...claude, provider: 'other' }).send(), null)
  f.choices.search = 'deepseek-search-api'
  const second = begin(f, claude, first.agent, 2)
  assert.equal(await second.send(), null)
  assert.equal(f.guards[0]({ agent: first.agent, name: 'web_search' }), undefined)
  delete f.choices.search
  assert.equal(await begin(f, claude, first.agent, 3).send(), 'native')
  assert.equal(f.calls.some(c => c.path.startsWith('/api/v1/tools/')), false)
})

test('explicit Arckép search and fetch run through the DSH web registry, scoped to a device and tool call', async t => {
  const f = await fixture(t, { web: { search: 'arckep', fetch: 'arckep' }, routes: {
    '/api/v1/tools/search': () => json(200, { results: [{ ...page, title: 'Current', snippet: 'Short', summary: 'Long' }] }),
    '/api/v1/tools/fetch': () => json(200, { content: 'Full page' }),
  } })
  await f.run('connect')
  const step = begin(f, claude)
  assert.equal(await step.send(), null)
  assert.equal(await f.web.searchReady('arckep'), true)
  assert.equal(await f.web.searchReady('foreign'), false)
  const search = q => step.tool('web_search', () => f.web.search({ ...query, query: q }))
  await assert.rejects(search('ю'.repeat(129)), /128 characters/)
  const article = await search('one')
  assert.equal(article.sources[0].title, 'Current')
  await search('one')
  await search('two')
  const result = await step.tool('web_fetch', () => f.web.fetch(page))
  assert.deepEqual(result.body, { kind: 'text', content: 'Full page' })
  const orders = f.calls.filter(c => c.path.startsWith('/api/v1/tools/'))
  assert.equal(orders.length, 4)
  const ids = orders.map(c => c.init.headers['Idempotency-Key'])
  assert.equal(ids[0], ids[1])
  assert.equal(new Set(ids).size, 3)
  assert.equal(orders[0].init.headers.authorization, 'Bearer ' + OTHER_KEY)
  assert.deepEqual(JSON.parse(orders[0].init.body), { query: 'one', count: 4, need_content: false })
  await assert.rejects(f.web.fetch(page))
  await assert.rejects(begin(f, { ...claude, provider: 'other' }).tool('web_fetch', () => f.web.fetch(page)))
  f.routes['/api/v1/dsh/device'] = () => json(200, { ...PROFILE, search: false })
  await f.run('check')
  await assert.rejects(search('one'))
  delete f.choices.search
  assert.equal(await begin(f, claude).send(), 'none')
  assert.equal(f.calls.filter(c => c.path.startsWith('/api/v1/tools/')).length, 4)
})
