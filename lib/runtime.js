import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { ArckepError, MCP_AUTH } from './api.js'
import { BASE_URL, PROVIDER, RECOMMENDED, profile } from './catalog.js'
import { installWeb } from './web.js'

const FEATURES = ['media']
const REJECTED_STATUSES = new Set([400, 401, 402, 403, 404, 422])

/** Keep the SDK request and its lazy iteration in one request-local context.
 * A session can make parallel auxiliary calls with the same model and prompt.
 * The UUID belongs to this stream, including any repeated header preparation.
 */
function bindStream(scope, call, next, done) {
  const stream = scope.run(call, next)
  return (async function* () {
    const iterator = scope.run(call, () => stream[Symbol.asyncIterator]())
    let finished = false
    let exhausted = false
    let streamed = false
    try {
      while (true) {
        const result = await scope.run(call, () => iterator.next())
        if (result.done) { exhausted = true; return }
        const chunk = result.value
        if (chunk.type === 'finish') {
          const rejected = chunk.reason?.kind === 'error' && !streamed
            && REJECTED_STATUSES.has(chunk.reason?.failure?.status)
          finished = rejected || !['error', 'aborted'].includes(chunk.reason.kind)
        } else if (chunk.type !== 'usage') {
          streamed = true
        }
        yield chunk
      }
    } finally {
      try {
        if (!exhausted) await scope.run(call, () => iterator.return?.())
      } finally {
        if (call.sent) done(call, finished)
      }
    }
  })()
}

export function createRuntime(ctx, { changed, settled, alternateChat, order }) {
  const requests = new AsyncLocalStorage()
  const agents = new WeakMap()
  const steps = new WeakMap()
  const mounts = new Map()
  const draining = new Set()
  let route
  let llm
  let mcp
  let current
  let models = []
  let paused = {}
  let failures = []
  let activeDevice = null
  let published
  let baseURL = BASE_URL
  let unknown = []

  function belongs(request) {
    return route && request.provider === PROVIDER && models.some(m => m.id === request.model)
  }

  function enabled(step) {
    return Boolean(route && current?.search && !paused.search &&
      (!step || (step.device === activeDevice && belongs(step))))
  }

  const web = installWeb(ctx, { active: enabled, stepOf: agent => agents.get(agent), order, changed })

  ctx.on('llm/stream', (options, next) => {
    if (!belongs(options)) return next()
    // In 0.4.0-rc.2 the loop carries the exact turn signal and session ID
    // across every attempt in step(). A purpose identifies auxiliary work.
    const step = options.purpose === undefined && options.signal ? steps.get(options.signal)?.get(options.sessionId) : undefined
    const call = step && step.model === options.model
      ? { device: step.device, id: step.id, model: options.model, baseURL: step.baseURL, sent: false }
      : { device: activeDevice, id: randomUUID(), model: options.model, baseURL, sent: false }
    // DSH freezes the request and logs its full declaration. The Studio API
    // removes the competing web_search function on Automatic, even if the
    // selected model has no native search. Explicit DSH choices pass through.
    if (step && step.model === options.model && step.automatic) {
      call.search = step.native && enabled(step) ? 'native' : 'none'
    }
    return bindStream(requests, call, next, (attempt, finished) => {
      if (attempt.device !== activeDevice) return
      unknown = unknown.filter(item => item.id !== attempt.id)
      if (!finished) unknown = [{ id: attempt.id, model: attempt.model }, ...unknown].slice(0, 10)
      settled()
    })
  })

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const call = requests.getStore()
    if (request.provider !== PROVIDER || (!route && !call)) return next()
    if (!belongs(request) || !call || request.baseURL !== call.baseURL || call.device !== activeDevice
        || call.model !== request.model) throw new Error('Arckép connection changed. Check the plugin and start a new request.')
    const out = next()
    out.set('Idempotency-Key', call.id)
    out.delete('X-Arckep-Search')
    if (call.search) out.set('X-Arckep-Search', call.search)
    call.sent = true
    return out
  })

  // The active step may have a different route from the next selection.
  ctx.on('agent/pre-step', ({ agent, modelSelection, signal, turn, step }, next) => {
    const previous = agents.get(agent)
    const id = previous && previous.device === activeDevice && previous.turn === turn && previous.step === step
      ? previous.id : randomUUID()
    const record = { ...modelSelection, device: activeDevice, turn, step, id,
      baseURL: id === previous?.id ? previous.baseURL : baseURL }
    // DSH's Automatic can otherwise send non-DeepSeek routes to a paid
    // DeepSeek key even if the current model has no native search.
    record.automatic = id === previous?.id ? previous.automatic : belongs(record) && web.automatic()
    record.native = id === previous?.id ? previous.native
      : record.automatic && enabled(record) && models.some(m => m.id === record.model && m.nativeSearch)
    agents.set(agent, record)
    if (signal && agent.session?.id) {
      if (!steps.has(signal)) steps.set(signal, new Map())
      steps.get(signal).set(agent.session.id, record)
    }
    return next()
  })
  function feature(name) {
    return FEATURES.find(f => (mounts.has(f) || draining.has(f)) && name.startsWith('mcp__arckep_' + f + '__'))
  }
  function guard(exec) {
    if (exec.name === 'web_search' && agents.get(exec.agent)?.automatic) {
      return 'Use built-in model search if available. Choose a web search provider in DSH to use web_search.'
    }
    const kind = feature(exec.name)
    if (!kind) return
    const step = agents.get(exec.agent)
    if (!mounts.has(kind) || paused[kind] || !current?.[kind] || !step || step.device !== activeDevice || !belongs(step)) {
      return 'This tool needs an Arckép model and an enabled device permission.'
    }
    if (exec.name.startsWith('mcp__arckep_media__create_')) {
      const key = exec.arguments?.idempotency_key
      if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
        return 'Supply idempotency_key (8–128 letters, digits, dots, underscores, colons or hyphens). Reuse it for the same order.'
      }
    }
  }
  ctx.on('tools/result', exec => {
    if (feature(exec.name)) settled()
  })

  function withdraw() {
    const release = route
    route = published = undefined
    if (release) {
      release()
      llm?.emit('llm/models-updated', PROVIDER)
    }
  }

  function syncModels() {
    if (!llm || !models.length) return withdraw()
    const next = profile(models, alternateChat?.() === true)
    const hash = JSON.stringify(next)
    if (hash === published) return
    if (route) route.replace(next)
    else {
      if (llm.llm.listProviders().some(p => p.id === PROVIDER)
          || llm.llm.listConfigurableProviders().some(p => p.provider === PROVIDER)) {
        throw new ArckepError('route_taken')
      }
      route = llm.piAiProviders.register(PROVIDER, next)
    }
    published = hash
    baseURL = next.baseURL
    llm.emit('llm/models-updated', PROVIDER)
  }

  function syncTool(kind) {
    const allowed = Boolean(mcp && current?.[kind] && !paused[kind] && route)
    if (allowed === mounts.has(kind)) return
    if (!allowed) {
      const remove = mounts.get(kind)
      mounts.delete(kind)
      draining.add(kind)
      remove()
      return
    }
    const off = mcp.mcpManager.register('arckep_' + kind, {
      transport: 'streamable-http',
      url: BASE_URL + '/mcp',
      headers: { Authorization: MCP_AUTH, 'X-Arckep-Profile': 'dsh-' + kind },
      toolLoading: 'on-demand',
      toolCallTimeoutMs: 360_000,
    })
    draining.delete(kind)
    mounts.set(kind, off)
  }

  function sync() {
    failures = []
    try { syncModels() } catch (error) {
      failures.push(error instanceof ArckepError ? error.code : 'models')
    }
    for (const kind of FEATURES) {
      try { syncTool(kind) } catch { failures.push(kind) }
    }
    changed()
  }

  ctx.inject(['piAiProviders', 'llm'], child => {
    child.effect(() => {
      llm = child
      sync()
      return () => { llm = undefined; sync() }
    }, 'arckep: chat route')
  })
  ctx.inject(['tools'], child => { child.tools.guard(guard) })
  ctx.inject(['mcpManager', 'tools'], child => {
    child.effect(() => {
      mcp = child
      sync()
      return () => { mcp = undefined; sync() }
    }, 'arckep: tool profiles')
  })

  function selection() {
    return ctx.get('agentDefaultModel')?.currentSelection?.()
  }

  // The stock Web composition has a model even before first sign-in.
  async function emptyProfile(previous) {
    if (llm.llm.listProviders().some(p => ![PROVIDER, 'deepseek-official', 'deepseek-account'].includes(p.id))) return false
    if (!previous || previous.reasoningEffort) return false
    const stock = previous.provider === 'deepseek-official' && previous.model === 'deepseek-flash'
    if (!stock && (previous.provider || previous.model)) return false
    const auth = ctx.get('deepseekAuth')
    if (!auth) return false
    // Check the profile, not a billable conversation. In DSH 0.4.0-rc.2
    // passing deepseek-official hides the account even when signed in.
    const candidates = auth.candidates({
      consumer: 'dsh-arckep', accepts: ['account', 'api-key'], billing: 'auto',
      destination: { path: '/v1/chat/completions' },
    })
    if (candidates.length !== 2 || candidates.some(c => 'unresolved' in c)
        || !['account', 'api-key'].every(kind => candidates.some(c => c.kind === kind))) return false
    for (const candidate of candidates) if (await candidate.configured() !== false) return false
    return true
  }

  async function select(model, auto = false) {
    if (!route || !models.some(m => m.id === model)) throw new ArckepError('models')
    const defaults = ctx.get('agentDefaultModel')
    if (!defaults || !ctx.get('configEditor')) throw new ArckepError('selection')
    const previous = selection()
    const device = activeDevice
    if (auto && (model !== RECOMMENDED || !await emptyProfile(previous)
        || device !== activeDevice || JSON.stringify(selection()) !== JSON.stringify(previous))) return
    await defaults.saveSelection({ provider: PROVIDER, model })
    const saved = selection()
    if (saved?.provider !== PROVIDER || saved.model !== model) throw new ArckepError('selection')
    changed()
  }

  return {
    select,
    update(device, catalog, disabled) {
      const before = enabled()
      if (current?.id !== device?.id) {
        activeDevice = device ? {} : null
        unknown = []
      }
      current = device
      models = catalog
      paused = disabled
      sync()
      if (before !== enabled()) web.refresh()
    },
    status() {
      const selected = selection()
      return {
        chat: Boolean(route),
        tools: Object.fromEntries(FEATURES.map(k => [k, mounts.has(k)])),
        failures: web.failed() ? [...failures, 'web'] : [...failures],
        selected: selected?.provider === PROVIDER ? selected.model : null,
        unknown,
      }
    },
  }
}
