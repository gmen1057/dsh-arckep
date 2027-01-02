import { Context } from '@deepseek-ai/cordis'
import { DeepSeekAuth } from '@deepseek-ai/dsh-deepseek-auth'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import { setImmediate as tick } from 'node:timers/promises'
import { createApiClient, DEVICE_KEY, KEY_NAME } from '../lib/api.js'
import { createDevice } from '../lib/device.js'
import { createService } from '../lib/service.js'
import { fakeFetch, json, KEY, OTHER_KEY, BALANCE_BODY, USAGE_BODY } from './helpers.mjs'

export const CODE = 'long_polling_secret_do_not_expose'
export const FLOW = {
  device_code: CODE, user_code: 'BCDF-1234', verification_uri_complete: 'https://evil.example',
  expires_in: 600, interval: 5,
}
export const PROFILE = {
  id: 55, name: 'DeepSeek Harness', spent_rub: '100.50', reserved_rub: '30.25',
  media: true, search: true,
}
export const CLAUDE = {
  web_search_mode: 'provider', id: 'anthropic/claude-opus-5-6', name: 'Claude Opus 5.6', type: 'chat',
  capabilities: ['function_calling', 'streaming', 'vision'],
  context_window: 1_000_000, max_output_tokens: 128000,
  pricing_rub_per_1m: { input: 500, output: 2500, cache_read: 25 },
  reasoning_efforts: ['low', 'high', 'xhigh', 'max', 'future'],
}
export const FLASH = {
  ...CLAUDE, id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash', max_output_tokens: null,
  reasoning_efforts: ['none', 'minimal', 'low', 'high'], capabilities: ['function_calling', 'streaming'],
  pricing_rub_per_1m: { input: 39.75, output: 159, input_night: 19.875, output_night: 79.5 },
}
export const MODELS = { object: 'list', data: [CLAUDE, FLASH] }

export async function settled(source) {
  for (let i = 0; i < 100 && source.snapshot().operation; i++) await tick()
  if (source.snapshot().operation) throw new Error('did not settle')
  return source.snapshot()
}

export async function fixture(t, options = {}) {
  const ctx = new Context()
  const storage = new Map([[KEY_NAME, KEY]])
  if (options.connected) storage.set(DEVICE_KEY, OTHER_KEY)
  if (options.signedIn === 'api-key') storage.set('DEEPSEEK_API_KEY', 'test-only')
  const supplied = ref => ref === DEVICE_KEY && options.env
  const credentials = {
    describe: async ref => ({ writable: !supplied(ref), configured: storage.has(ref) }),
    resolve: async ref => storage.has(ref) ? { value: storage.get(ref), source: supplied(ref) ? 'env' : 'file' } : undefined,
    set: async (ref, value) => {
      if (options.writeFailure) throw new Error(CODE)
      if (!options.dropWrite) storage.set(ref, value)
      ctx.emit('credentials/reference-updated', ref)
    },
    unset: async ref => { storage.delete(ref); ctx.emit('credentials/reference-updated', ref) },
  }
  ctx.provide('credentials', credentials)
  const providers = new Map()
  const events = []
  const tools = new Map()
  const guards = []
  let selection = options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
  ctx.provide('agentDefaultModel', {
    currentSelection: () => selection,
    saveSelection: async next => { selection = next },
  })
  ctx.provide('configEditor', {})
  const choices = options.web ?? {}
  const web = new WebRuntime(ctx, {
    searchProvider: { get: () => choices.search },
    fetchProvider: { get: () => choices.fetch },
  })
  if (!options.noAuth) {
    // With the stock routes mounted, DSH filters candidates by the billing route.
    const auth = new DeepSeekAuth(ctx)
    auth.connect('api-key', 'deepseek-official', () => ({ baseURL: 'https://example.org' }))
    auth.connect('account', 'deepseek-account', () => ({ baseURL: options.unresolved ? '' : 'https://example.org' }))
    ctx.provide('deepseekAccount', {
      resolveRequestCredential: async () => options.signedIn === 'account' ? {} : undefined,
    })
  }
  ctx.provide('llm', {
    listProviders: () => [...providers.keys(), ...options.foreign ?? []].map(id => ({ id })),
    listConfigurableProviders: () => [],
  })
  ctx.on('llm/models-updated', id => events.push(id))
  ctx.provide('piAiProviders', {
    register(name, value) {
      providers.set(name, value)
      return Object.assign(() => providers.delete(name), { replace: next => providers.set(name, next) })
    },
  })
  ctx.provide('mcpManager', {
    register(name, value) {
      if (options.conflict === name) throw new Error('already registered')
      tools.set(name, value)
      return () => tools.delete(name)
    },
  })
  ctx.provide('tools', { guard(fn) { guards.push(fn) } })
  const routes = {
    '/api/dsh/device/start': () => json(200, FLOW),
    '/api/dsh/device/poll': () => json(200, { status: 'approved', key: OTHER_KEY }),
    '/api/v1/dsh/activate': () => json(200, { ...PROFILE, key: OTHER_KEY, device_code: CODE }),
    '/api/v1/dsh/device': ({ init }) => init.method === 'DELETE' ? new Response(null, { status: 204 }) : json(200, PROFILE),
    '/api/v1/models': () => json(200, MODELS),
    '/api/v1/balance': () => json(200, BALANCE_BODY),
    '/api/v1/usage': () => json(200, USAGE_BODY),
    ...options.routes,
  }
  const fetchImpl = fakeFetch(routes)
  const api = createApiClient({ fetchImpl })
  const legacy = createService({ api, credentials: {
    describe: () => credentials.describe(KEY_NAME), resolve: () => credentials.resolve(KEY_NAME),
  } })
  let now = 100_000
  const intervals = []
  const account = createDevice(ctx, {
    api, legacy, now: () => now, pause: options.pause ?? (async ms => { now += ms; intervals.push(ms) }),
  })
  ctx.on('credentials/reference-updated', account.changed)
  t.after(async () => { account.dispose(); legacy.dispose(); await ctx.fiber.dispose() })
  await tick()
  async function run(action, args) {
    await account.command({ action, ...args })
    return settled(account.source)
  }
  return {
    account, ctx, web, choices, providers, tools, run, storage, guards, routes, events, intervals,
    calls: fetchImpl.calls, selection: () => selection,
  }
}
