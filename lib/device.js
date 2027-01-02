import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ArckepError, DEVICE_KEY, MANAGE, isValidKey } from './api.js'
import { parseCatalog, RECOMMENDED } from './catalog.js'
import { normalizeDecimal } from './decimal.js'
import { createRuntime } from './runtime.js'
import { createService } from './service.js'

const PREFS = 'ARCKEP_DSH_PAUSED'
const SOURCES = new Set(['env', 'project-env', 'user-env'])
const DENIED = new Set(['unauthorized', 'forbidden'])
const ACTIONS = new Set(['check', 'connect', 'disconnect', 'media', 'select'])
const fail = code => { throw new ArckepError(code) }
const classification = error => error instanceof ArckepError ? error.code : 'credentials'

/** Allowlist every field that is allowed to cross the Host boundary. */
export function deviceView(raw) {
  if (!Number.isSafeInteger(raw?.id) || raw.id < 1 || typeof raw.media !== 'boolean'
      || typeof raw.search !== 'boolean') fail('bad_response')
  const result = { id: raw.id, media: raw.media, search: raw.search }
  for (const field of ['spent_rub', 'reserved_rub']) {
    const amount = normalizeDecimal(raw[field])
    if (amount === null) fail('bad_response')
    result[field] = amount
  }
  return result
}

async function login(api, signal, announce, pause, now) {
  const flow = await api.start(signal)
  if (typeof flow?.user_code !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(flow.user_code)
      || typeof flow.device_code !== 'string' || !flow.device_code || flow.device_code === flow.user_code
      || !Number.isSafeInteger(flow.expires_in) || flow.expires_in < 1
      || !Number.isSafeInteger(flow.interval) || flow.interval < 1) fail('bad_response')
  const until = now() + Math.min(600, flow.expires_in) * 1000
  // Construct our own public link. Never forward a URL or polling secret from the response.
  announce(flow.user_code, MANAGE + '?code=' + flow.user_code)
  let interval = Math.max(5, flow.interval) * 1000
  while (!signal.aborted && now() < until) {
    await pause(Math.min(until - now(), interval), undefined, { signal })
    signal.throwIfAborted()
    if (now() >= until) break
    let answer
    try {
      answer = await api.poll(flow.device_code, signal)
    } catch (error) {
      if (!['network', 'timeout', 'rate_limited', 'server_error'].includes(error.code)) throw error
      interval = Math.max(error.retryAfterMs ?? 0, Math.min(60_000, interval * 2))
      continue
    }
    signal.throwIfAborted()
    switch (answer?.status) {
      case 'pending': break
      case 'slow_down': interval += 5000; break
      case 'approved':
        if (!isValidKey(answer.key)) fail('bad_response')
        return answer.key
      case 'expired': case 'denied': fail(answer.status); break
      default: fail('bad_response')
    }
  }
  fail('expired')
}

/** One account per Host profile. No secret or response text is held by the public view. */
export function createDevice(ctx, { api, legacy, defaults, now = Date.now, pause = delay }) {
  const listeners = new Set()
  const changed = () => { for (const listener of listeners) listener() }
  let profile = null
  let key
  let stored = false
  let catalog = []
  let paused = {}
  let operation
  let result
  let error
  let unconfirmed = false
  let catalogDue = 0
  let catalogError = false
  let catalogMisses = 0
  let refreshTimer
  let afterCall
  let refreshPending = false
  let updating = false
  let disposed = false
  let controller
  let pending
  let checkedAt
  let autoSelect = false
  const lifetime = new AbortController()
  const balance = createService({
    api: { getBalance: (key, signal) => api.getBalance(key, signal, true), getUsage: api.getUsage },
    defaults: { ...defaults, keyOnly: true }, logger: ctx.logger,
    credentials: {
      resolve: async () => key ? { value: key, source: 'device' } : undefined,
      describe: async () => ({ writable: false }),
    },
  })
  const runtime = createRuntime(ctx, { changed, alternateChat: () => api.alternateChat,
    async order(kind, body, id, signal) {
      const saved = key
      if (!saved || await read() !== saved ||
          key !== saved || !profile?.search || paused.search || disposed) fail('forbidden')
      signal?.throwIfAborted()
      try {
        return await api.web(saved, kind, body, id, signal)
      } finally { refreshAfterCall() }
    },
    settled: refreshAfterCall,
  })
  function refreshAfterCall() {
    if (disposed || !key) return
    // Coalesce simultaneous subagent/tool completions without making them wait for balance reads.
    clearTimeout(afterCall)
    afterCall = setTimeout(() => {
      balance.invalidate()
      if (operation) refreshPending = true
      else refresh()
    }, 500)
    afterCall.unref?.()
  }

  function clear() {
    key = profile = undefined
    catalog = []
    paused = {}
    catalogDue = catalogMisses = 0
    checkedAt = undefined
    autoSelect = catalogError = false
    balance.invalidate()
    runtime.update(null, [], {})
  }

  async function read() {
    const info = await ctx.credentials.describe(DEVICE_KEY)
    const resolved = await ctx.credentials.resolve(DEVICE_KEY)
    if (info?.writable === false || SOURCES.has(info?.source) || SOURCES.has(resolved?.source)) fail('read_only')
    if (resolved && !isValidKey(resolved.value)) fail('invalid_key')
    return resolved?.value
  }

  async function write(value) {
    updating = true
    try {
      if (value) await ctx.credentials.set(DEVICE_KEY, value)
      else await ctx.credentials.unset(DEVICE_KEY)
      if (await read() !== value) fail('credentials')
    } finally { updating = false }
  }

  async function forget(value) {
    if (value && await read() === value) await write(undefined)
    stored = false
  }

  async function check(signal, activation) {
    const value = await read()
    signal.throwIfAborted()
    if (activation && value !== activation.value) fail('credentials')
    stored = Boolean(value)
    if (value !== key) clear()
    if (!value) return
    try {
      let status = activation?.device
      if (!status) {
        try {
          status = await api.device(value, signal)
        } catch (cause) {
          if (cause.code !== 'activation_required' || value !== await read()) throw cause
          signal.throwIfAborted()
          status = await api.activate(value, signal)
          autoSelect = true
        }
      }
      const device = deviceView(status)
      signal.throwIfAborted()
      if (profile && profile.id !== device.id) clear()
      if (!profile) {
        const saved = (await ctx.credentials.resolve(PREFS))?.value
        signal.throwIfAborted()
        const fields = saved?.split('.') ?? []
        paused = fields[0] === String(device.id) ? { media: fields.includes('media'), search: fields.includes('search') } : {}
      }
      key = value
      profile = device
      if (activation) autoSelect = true
      checkedAt = now()
      runtime.update(profile, catalog, paused)
    } catch (cause) {
      if (DENIED.has(cause.code)) {
        clear()
        // A disabled account (403) may be re-enabled. Only discard invalid credentials.
        if (cause.code === 'unauthorized') await forget(value)
      }
      throw cause
    }
    if (now() >= catalogDue) {
      try {
        const listing = parseCatalog(await api.models(value, signal))
        signal.throwIfAborted()
        catalog = listing
        catalogMisses = 0
        catalogError = !listing.length
        catalogDue = now() + 15 * 60_000
      } catch (cause) {
        signal.throwIfAborted()
        if (DENIED.has(cause.code)) catalog = []
        catalogError = true
        catalogDue = now() + Math.min(30 * 60_000, 60_000 * 2 ** catalogMisses++)
      }
      runtime.update(profile, catalog, paused)
    }
    if (autoSelect && runtime.status().chat) {
      autoSelect = false
      if (catalog.some(m => m.id === RECOMMENDED)) await runtime.select(RECOMMENDED, true).catch(() => {})
    }
    await balance.getState({ keyOnly: true })
  }

  async function execute(kind, arg, signal) {
    if (kind === 'check') return check(signal)
    if (kind === 'connect') {
      if (await read()) fail('already_connected')
      const value = await login(api, signal, (code, authorizationUrl) => {
        if (signal.aborted) return
        operation = { ...operation, phase: 'waiting', code, authorizationUrl }
        changed()
      }, pause, now)
      signal.throwIfAborted()
      operation = { id: operation.id, kind, phase: 'saving', cancellable: false }
      changed()
      if (await read()) fail('already_connected')
      signal.throwIfAborted()
      await write(value)
      stored = true
      signal.throwIfAborted()
      // Unactivated keys expire on the server if storage failed or this Host disappeared.
      let activated
      try {
        activated = await api.activate(value, signal)
      } catch (cause) {
        if (!['network', 'timeout', 'server_error'].includes(cause.code)) throw cause
        // Did the activation reach the server? Read the stored key's status
        // before trying to complete this same device, never mint a second key.
      }
      unconfirmed = false
      await check(signal, { value, device: activated })
      return
    }
    if (kind === 'disconnect') {
      const value = await read()
      if (!value) { stored = false; return }
      await forget(value)
      try {
        await api.revoke(value, signal)
        unconfirmed = false
      } catch (cause) {
        if (cause.code === 'unauthorized') return
        unconfirmed = true
        fail('revoke')
      }
      return
    }
    if (!profile || !key || key !== await read()) fail('unauthorized')
    if (kind === 'select') return runtime.select(arg)
    if (!profile[kind]) fail('forbidden')
    const next = { ...paused, [kind]: !paused[kind] }
    const setting = [profile.id, 'paused', ...['media', 'search'].filter(k => next[k])].join('.')
    await ctx.credentials.set(PREFS, setting)
    signal.throwIfAborted()
    paused = next
    runtime.update(profile, catalog, paused)
  }

  function snapshot() {
    return {
      account: {
        profile, stored, paused, catalogError, checkedAt, unconfirmed, error,
        ...runtime.status(),
      },
      operation, result,
    }
  }

  function start(kind, arg) {
    if (disposed || operation || !ACTIONS.has(kind)) fail('busy')
    const id = randomUUID()
    controller = new AbortController()
    const { signal } = controller
    operation = { id, kind, phase: kind, cancellable: kind === 'connect' }
    if (kind === 'disconnect') clear()
    result = error = undefined
    clearTimeout(refreshTimer)
    pending = Promise.resolve().then(() => execute(kind, arg, signal)).then(
      () => { result = { id, kind, outcome: 'succeeded' } },
      cause => {
        error = signal.aborted ? undefined : classification(cause)
        if (error === 'read_only') clear()
        result = { id, kind, outcome: signal.aborted ? 'cancelled' : 'failed', failure: error }
      },
    ).finally(() => {
      operation = controller = undefined
      if (disposed) return
      changed()
      if (refreshPending) {
        refreshPending = false
        refresh()
      } else if (stored) {
        refreshTimer = setTimeout(refresh, 60_000)
        refreshTimer.unref?.()
      }
    })
    changed()
    return id
  }

  function refresh() {
    if (!operation && !disposed) start('check')
  }
  async function cancel(id) {
    if (operation?.cancellable && operation.id === id) {
      controller.abort()
      await pending
    }
  }

  return {
    source: {
      snapshot, start, refresh, cancel,
      observe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    },
    async command(body) {
      if (body.action === 'cancel') await cancel(body.id)
      else if (body.action === 'recover') {
        if (!key || key !== await read()) fail('unauthorized')
        const saved = key
        const answer = await api.operation(saved, body.id, lifetime.signal)
        if (saved !== key || !['running', 'completed', 'unknown'].includes(answer?.status)) fail('bad_response')
        return { status: answer.status, text: answer.status === 'completed' && typeof answer.text === 'string' ? answer.text : null }
      } else {
        if (operation?.kind === 'check') await pending
        start(body.action, body.model)
        if (body.action !== 'connect') await pending
      }
      return { ok: true }
    },
    async getState(options = {}) {
      if (options.force && !operation) {
        catalogDue = 0
        start('check')
        await pending
      }
      const saved = key
      const data = saved ? await balance.getState({ ...options, keyOnly: true }) : await legacy.getState(options)
      if (saved !== key) return this.getState()
      const { account } = snapshot()
      return {
        ...data,
        device: {
          ...account, operation, manage: MANAGE,
          models: catalog.map(({ id, name, price, nativeSearch }) => ({ id, name, price, nativeSearch })),
        },
      }
    },
    async setKey(...args) {
      if (key || stored) fail('read_only')
      await legacy.setKey(...args)
      return this.getState(args[1])
    },
    async clearKey(...args) {
      if (key || stored) fail('read_only')
      await legacy.clearKey(...args)
      return this.getState(args[0])
    },
    changed(ref) {
      if (ref !== DEVICE_KEY || updating || disposed) return
      clear()
      if (operation) {
        controller.abort()
        refreshPending = true
      } else refresh()
    },
    dispose() {
      disposed = true
      controller?.abort()
      lifetime.abort()
      clearTimeout(refreshTimer)
      clearTimeout(afterCall)
      listeners.clear()
      clear()
      balance.dispose()
    },
  }
}
