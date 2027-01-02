import { ArckepError, DEVICE_KEY, FALLBACK_ORIGIN, ORIGIN, cleanText } from './api.js'
import { normalizeDecimal } from './decimal.js'

export const PROVIDER = 'arckep'
export const BASE_URL = ORIGIN + '/api/v1'
export const BACKUP_URL = FALLBACK_ORIGIN + '/api/v1'
export const RECOMMENDED = 'deepseek/deepseek-flash'
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PRICES = ['input', 'output', 'cache_read', 'input_long', 'output_long', 'long_context_threshold', 'input_night', 'output_night']
const positive = n => Number.isSafeInteger(n) && n > 0

/** Map only proven capabilities. Never let provider fields from discovery change routing. */
export function parseCatalog(list) {
  if (!Array.isArray(list?.data)) throw new ArckepError('bad_response')
  const seen = new Set()
  const models = []
  for (const item of list.data) {
    if (item?.type !== 'chat' || !Array.isArray(item.capabilities)) continue
    const { id, capabilities } = item
    if (!capabilities.includes('streaming') || !capabilities.includes('function_calling')) continue
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(id)
        || seen.has(id) || !positive(item.context_window)) continue
    const price = {}
    for (const k of PRICES) {
      const amount = normalizeDecimal(item.pricing_rub_per_1m?.[k])
      if (amount !== null && !amount.startsWith('-')) price[k] = amount
    }
    if (!price.input || !price.output) continue
    const efforts = EFFORTS.filter(level => Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.includes(level))
    models.push({
      id,
      nativeSearch: item.web_search_mode === 'provider',
      name: cleanText(item.name, 128) || id,
      input: capabilities.includes('vision') ? ['text', 'image'] : ['text'],
      contextWindow: item.context_window,
      ...(positive(item.max_output_tokens) ? { maxTokens: Math.min(item.max_output_tokens, item.context_window) } : {}),
      reasoningEfforts: efforts.length === 0 ? false : Object.fromEntries(efforts.map(level => [level, level])),
      price,
    })
    seen.add(id)
  }
  if (!models.length && list.data.length) throw new ArckepError('bad_response')
  return models
}

export function profile(models, alternate = false) {
  return {
    displayName: 'Arckép',
    api: 'openai-completions',
    baseURL: alternate ? BACKUP_URL : BASE_URL,
    apiKeyEnv: DEVICE_KEY,
    // Pass each model's published output limit to DSH. Omitting maxTokens
    // makes dsh-llm-pi-ai fall back to 128 000, which pi-ai sends on every
    // completions request (failing 64K/65K models and capping higher ones).
    models: models.map(({ price, nativeSearch, ...model }) => model),
    compat: {
      supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false,
      supportsReasoningEffort: true, thinkingFormat: 'openai', maxTokensField: 'max_tokens',
      supportsUsageInStreaming: true,
    },
    retryPolicy: { mode: 'normal', maxRetries: 0 },
    streamIdleTimeoutMs: 1_620_000,
    timeoutMs: 1_620_000,
  }
}
