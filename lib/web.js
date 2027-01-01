import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { ArckepError } from './api.js'
import { PROVIDER } from './catalog.js'

// 0.4.0-rc.2 exposes the provider *list* publicly, but no effective-selection
// getter. Mirror WebRuntime's two live fields (including the launch override).
// If that contract changes, never assume "Automatic" or charge a fallback.
function selected(web, kind) {
  if (!web) return undefined
  const field = kind + 'Provider'
  try {
    const setting = web.config?.[field]
    if (typeof setting?.get !== 'function') return null
    return setting.get() ?? web[field + 'Env']
  } catch { return null }
}

const SEARCH = {
  en: 'Search from an Arckép chat. A search with results costs ₽0.10, in addition to chat charges.',
  ru: 'Поиск в чатах Arckép. Запрос с результатами стоит 10 копеек сверх платы за чат.',
}
const FETCH = {
  en: 'Read pages in Arckép chats. Each page returned costs ₽0.10, in addition to chat charges.',
  ru: 'Чтение страниц в чатах Arckép. За каждую прочитанную страницу спишется 10 копеек сверх платы за чат.',
}

export function installWeb(ctx, { active, stepOf, order, changed }) {
  const calls = new AsyncLocalStorage()
  let web
  let failed = false

  // A web tool can submit several queries in parallel. Fetch carries no
  // provider ID. Bind both to the actual DSH tool execution and device.
  ctx.on('tools/execute', (exec, next) => {
    if (!['web_search', 'web_fetch'].includes(exec.name)) return next()
    const step = stepOf(exec.agent)
    return calls.run({ step, name: exec.name, callId: exec.callId }, next)
  })

  async function submit(kind, body, signal) {
    const execution = calls.getStore()
    const step = execution?.step
    if (!step || !execution.callId || execution.name !== 'web_' + kind ||
        !active(step) || selected(web, kind) !== PROVIDER || (kind === 'search' && step.native)) {
      throw new ArckepError('forbidden')
    }
    const id = createHash('sha256').update(JSON.stringify([step.id, execution.callId, kind, body])).digest('hex')
    return order(kind, body, id, signal)
  }

  ctx.inject(['web'], child => {
    const service = child.web
    web = service
    const base = kind => ({
      id: PROVIDER,
      title: 'Arckép',
      description: kind === 'search' ? SEARCH : FETCH,
      // Even as the only installed provider, Arckép must never win auto-selection.
      available: () => selected(service, kind) === PROVIDER,
      ready: async route => route === PROVIDER && active(),
    })
    const release = []
    try {
      release.push(service.registerSearchProvider({
        ...base('search'),
        async search({ query, maxResults, llmProvider }, signal) {
          if (llmProvider !== PROVIDER) throw new ArckepError('forbidden')
          if (Array.from(query).length > 128) throw new Error('Arckép search accepts up to 128 characters per query. Shorten the query and try again.')
          const count = Math.min(maxResults ?? 10, 50)
          const data = await submit('search', { query, count, need_content: false }, signal)
          if (!Array.isArray(data?.results)) throw new ArckepError('bad_response')
          const sources = data.results.map(({ url, title, snippet, summary, date }) => ({
            url, title, snippet, summary, ...(date ? { publishedAt: date } : {}),
          }))
          return { sources, truncated: false }
        },
      }))
      release.push(service.registerFetchProvider({
        ...base('fetch'),
        async fetch({ url }, signal) {
          const data = await submit('fetch', { url }, signal)
          if (typeof data?.content !== 'string' || !data.content) throw new ArckepError('bad_response')
          return { url, statusCode: 200, body: { kind: 'text', content: data.content }, truncated: false }
        },
      }))
    } catch {
      for (const off of release.splice(0)) off()
      failed = true
    }
    child.effect(() => () => {
      web = undefined
      failed = false
      for (const off of release) off()
    }, 'arckep: web providers')
    changed()
  })

  // dsh-tool-web refreshes readiness on provider changes, but not on every
  // volatile settings edit. A different service can require different credentials.
  ctx.on('settings/document-updated', ns => {
    if (web && ns === 'web') ctx.emit('web/providers-changed')
  })
  return {
    automatic: () => selected(web, 'search') === undefined,
    refresh() { if (web) ctx.emit('web/providers-changed') },
    failed: () => failed,
  }
}
