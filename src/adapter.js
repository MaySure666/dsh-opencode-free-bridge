// DSH LlmAdapter：把 Harness 的 GenerateOptions 转成上游请求，
// 再把 SSE 流转换为 DSH StreamChunk 序列。严格遵循 StreamChunk 协议义务：
//   usage 必须在 finish 之前、finish 必须是最后一片、block-start 与 block-end 成对。

import { createHash } from 'node:crypto'
import {
  applyFreeLaneProfile, classifyFreeLaneError, detectWireProtocol,
  normalizeWireEvents, mintSessionId,
} from './wire-profile.js'

const STABLE_CODES = {
  401: 'AUTH',
  403: 'AUTH',
  404: 'MODEL_UNAVAILABLE',
  408: 'TIMEOUT',
  410: 'MODEL_DEPRECATED',
  426: 'UPGRADE_REQUIRED',
  429: 'RATE_LIMIT',
  413: 'CONTEXT_WINDOW_EXCEEDED',
  500: 'PROVIDER_HTTP_ERROR',
  502: 'TRANSPORT',
  503: 'TRANSPORT',
  504: 'TIMEOUT',
}

export function classifyError(status, body = '') {
  const text = String(body || '')
  if (status === 429 && /usage limit|quota/i.test(text)) return 'QUOTA'
  if (status === 403 && /FreeTierError|fingerprint/i.test(text)) return 'FINGERPRINT_REJECTED'
  if (status === 403 && /RegionError/i.test(text)) return 'REGION_BLOCKED'
  if (status === 410 || /ModelDeprecated/i.test(text)) return 'MODEL_DEPRECATED'
  if (status === 426 || /UpgradeRequired/i.test(text)) return 'UPGRADE_REQUIRED'
  if (status === 429 && /endpoint is unavailable/i.test(text)) return 'TRANSPORT'
  return STABLE_CODES[status] || 'PROVIDER_HTTP_ERROR'
}

export function makeLlmError(message, code, status) {
  const ErrorCtor = globalThis.__DSH_LLM_ERROR__ || null
  if (ErrorCtor && typeof ErrorCtor.fromFailure === 'function') {
    return ErrorCtor.fromFailure({ message, code, status })
  }
  const err = new Error(message)
  err.code = code
  err.status = status
  return err
}

export function attributionHeaders() {
  const fn = globalThis.__DSH_ATTRIBUTION_HEADERS__
  return typeof fn === 'function' ? fn() : {}
}

// 工具输出瘦身：保留头尾，避免 40KB git diff 直接吃掉上下文。
export function shrinkToolOutput(text, maxBytes) {
  if (typeof text !== 'string') return text
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const head = Math.floor(maxBytes * 0.65)
  const tail = maxBytes - head
  const marker = `\n…[trimmed ${buf.length - maxBytes} bytes by dsh-opencode-free-bridge]…\n`
  return Buffer.concat([
    buf.subarray(0, head),
    Buffer.from(marker, 'utf8'),
    buf.subarray(buf.length - tail),
  ]).toString('utf8')
}

// 稳定会话映射（供账号通道使用；免费车道使用 canonical descending id）。
export function sessionAffinityId(sessionId, salt = '') {
  const digest = createHash('sha256').update(`${sessionId || 'default'}:${salt}`).digest('hex')
  return `ses_${digest.slice(0, 12)}${digest.slice(12, 26)}`
}

// 上下文思考精简：只清除已确认成功完成轮次中的 reasoning 块，保留当前轮。
export function compactCompletedThinking(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map((m, idx) => {
    if (m.role !== 'assistant') return m
    const isCompleted = idx < messages.length - 1
    if (!isCompleted) return m
    if (Array.isArray(m.content)) {
      return { ...m, content: m.content.filter((p) => p?.type !== 'reasoning' && p?.type !== 'thinking') }
    }
    if (typeof m.reasoning === 'string') {
      const { reasoning, ...rest } = m
      return rest
    }
    return m
  })
}

export function normalizeMessages(messages, maxToolBytes, { compactThinking = false, vision = true } = {}) {
  const src = compactThinking ? compactCompletedThinking(messages) : (messages || [])
  return src.map((m) => {
    const msg = { role: m.role, content: m.content }
    if (m.role === 'tool' || m.toolCallId) {
      msg.role = 'tool'
      if (m.toolCallId) msg.tool_call_id = m.toolCallId
      if (typeof msg.content === 'string') msg.content = shrinkToolOutput(msg.content, maxToolBytes)
    }
    if (m.toolCalls?.length) {
      msg.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments || '{}' },
      }))
      msg.content = msg.content || null
    }
    if (typeof m.content === 'object' && m.content !== null) {
      msg.content = m.content.map((part) => {
        if (part.type === 'image' || part.type === 'image_url') {
          const url = part.url || part.image_url?.url
          if (!vision) return { type: 'text', text: '[image omitted: model is text-only]' }
          return { type: 'image_url', image_url: { url } }
        }
        return part
      })
    }
    return msg
  })
}

export function normalizeTools(tools) {
  return (tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || t.inputSchema || { type: 'object', properties: {} },
      strict: false,
    },
  }))
}

// 带首字节回放的 SSE 解析：先窥视响应体形状再决定解码协议，不丢失任何 token。
export function* parseSse(chunks, firstChunk = '') {
  let buffer = firstChunk
  let started = false
  for (const chunk of chunks) {
    if (!started && chunk) {
      started = true
      yield { __shape: chunk }
    }
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:'))
      if (!dataLines.length) continue
      const payload = dataLines.map((l) => l.slice(5).trimStart()).join('\n')
      if (payload === '[DONE]') return
      try { yield JSON.parse(payload) } catch { /* 忽略非 JSON 心跳 */ }
    }
  }
  if (buffer.trim()) {
    const dataLines = buffer.split(/\r?\n/).filter((l) => l.startsWith('data:'))
    if (dataLines.length) {
      try { yield JSON.parse(dataLines.map((l) => l.slice(5).trimStart()).join('\n')) } catch { /* ignore */ }
    }
  }
}

async function* readResponse(response) {
  const reader = response.body?.getReader()
  if (!reader) {
    yield await response.text()
    return
  }
  const decoder = new TextDecoder()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    yield decoder.decode(value, { stream: true })
  }
  yield decoder.decode()
}

// 将 OpenAI 兼容 SSE 事件翻译成 DSH StreamChunk，区分 reasoning 与 text 块。
export function* sseToStreamChunks(events) {
  let textIndex = null
  let textBuffer = ''
  let reasoningIndex = null
  let reasoningBuffer = ''
  const toolBlocks = new Map()
  let usage = null
  let finishReason = 'stop'
  let nextIndex = 0
  let truncatedReasoning = false

  const flushText = function* () {
    if (textIndex === null) return
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuffer } }
    textIndex = null
    textBuffer = ''
  }
  const flushReasoning = function* () {
    if (reasoningIndex === null) return
    yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningBuffer, truncated: truncatedReasoning } }
    reasoningIndex = null
    reasoningBuffer = ''
    truncatedReasoning = false
  }

  for (const evt of events) {
    if (evt.usage) {
      usage = {
        inputTokens: Number(evt.usage.prompt_tokens || 0),
        outputTokens: Number(evt.usage.completion_tokens || 0),
      }
    }
    const choice = evt.choices?.[0]
    if (!choice) continue
    const delta = choice.delta || choice.message || {}
    if (choice.finish_reason) {
      finishReason = choice.finish_reason
      if (finishReason === 'length' && reasoningIndex !== null && textIndex === null) truncatedReasoning = true
    }
    if (delta.reasoning_content || delta.reasoning) {
      const piece = delta.reasoning_content || delta.reasoning
      yield* flushText()
      if (reasoningIndex === null) {
        reasoningIndex = nextIndex++
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      reasoningBuffer += piece
      yield { type: 'reasoning-delta', index: reasoningIndex, text: piece }
    }
    if (delta.content) {
      yield* flushReasoning()
      if (textIndex === null) {
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      textBuffer += delta.content
      yield { type: 'text-delta', index: textIndex, text: delta.content }
    }
    for (const call of delta.tool_calls || []) {
      yield* flushText()
      yield* flushReasoning()
      const key = call.index ?? call.id ?? 0
      let state = toolBlocks.get(key)
      if (!state) {
        state = {
          index: nextIndex++,
          id: call.id || `call_${Date.now().toString(36)}`,
          name: '',
          arguments: '',
        }
        toolBlocks.set(key, state)
        yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
      }
      if (call.id) state.id = call.id
      if (call.function?.name) state.name += call.function.name
      const argDelta = call.function?.arguments || ''
      if (argDelta) {
        state.arguments += argDelta
        yield {
          type: 'tool-call-delta',
          index: state.index,
          id: state.id,
          name: state.name,
          argumentsDelta: argDelta,
        }
      }
    }
  }

  yield* flushText()
  yield* flushReasoning()
  for (const state of toolBlocks.values()) {
    yield {
      type: 'block-end',
      index: state.index,
      block: {
        type: 'tool-call',
        id: state.id,
        name: state.name,
        arguments: state.arguments || '{}',
      },
    }
  }
  if (usage) yield { type: 'usage', usage }
  yield {
    type: 'finish',
    reason: { kind: finishReason === 'tool_calls' ? 'tool-calls' : (finishReason === 'length' ? 'length' : 'stop') },
  }
}

export function needsStreamRecovery(chunks) {
  const last = chunks.at(-1)
  const hasReasoning = chunks.some((c) => c.type === 'reasoning-delta')
  const hasText = chunks.some((c) => c.type === 'text-delta')
  return Boolean(last?.type === 'finish' && last.reason?.kind === 'length' && hasReasoning && !hasText)
}

export class OpenCodeLlmAdapter {
  constructor(args) {
    this._init(args)
  }

  _init({ cfg, endpointFor, authFor, catalog, usage, onQuotaError, freeBridge, exitPool, credentialPool, probe }) {
    this.cfg = cfg
    this.endpointFor = endpointFor
    this.authFor = authFor
    this.catalog = catalog
    this.usage = usage
    this.onQuotaError = onQuotaError
    this.freeBridge = freeBridge
    this.exitPool = exitPool
    this.credentialPool = credentialPool
    this.probe = probe
    this.sessions = new Map()
  }

  providerInfo(provider) {
    return {
      id: provider,
      name: provider === this.cfg.accountRoute ? 'OpenCode 账号' : 'OpenCode 免费',
    }
  }

  providerRetryPolicy() {
    return undefined
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async listModels(provider = this.cfg.freeRoute) {
    const models = await this.catalog.refresh().catch(() => this.catalog.list())
    const seen = new Set()
    const out = []
    for (const m of models) {
      const id = String(m.id || '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({
        provider,
        id,
        name: m.displayName || m.name || id,
      })
    }
    return out
  }

  async resolveModel(provider, model, signal) {
    if (signal?.aborted) throw new Error('resolveModel aborted')
    await this.catalog.refresh({ signal: signal ? { signal } : undefined }).catch(() => {})
    const row = this.catalog.find(model)
    const contextWindow = Number(row?.context) > 0 ? Math.floor(Number(row.context)) : 200_000
    const defaultMaxTokens = Number(row?.maxOutput) > 0 ? Math.floor(Number(row.maxOutput)) : 32_768
    return {
      provider,
      id: String(model),
      name: row?.displayName || row?.name || String(model),
      context: { contextWindow },
      defaultMaxTokens,
    }
  }

  _sessionId(sessionKey) {
    const now = Date.now()
    const prev = this.sessions.get(sessionKey)
    if (prev && now - prev.at < this.cfg.sessionTtlMs) return prev.id
    const id = mintSessionId(now, prev ? prev.counter + 1 : 0)
    this.sessions.set(sessionKey, { id, at: now, counter: prev ? prev.counter + 1 : 0 })
    // 简单 LRU 上限，防止长期运行内存增长
    if (this.sessions.size > 256) {
      for (const [k, v] of this.sessions) if (now - v.at >= this.cfg.sessionTtlMs) this.sessions.delete(k)
      if (this.sessions.size > 256) this.sessions.delete(this.sessions.keys().next().value)
    }
    return id
  }

  async *stream(options) {
    const provider = options.provider || this.cfg.freeRoute
    const model = options.model
    const sessionKey = options.sessionId || options.conversationId || 'default'
    const isFree = provider === this.cfg.freeRoute
    const modelRow = this.catalog.find(model)
    const candidates = await this._candidates(provider, model)
    let firstError = null

    for (const candidate of candidates) {
      try {
        yield* this._attempt(options, { provider, model, sessionKey, isFree, modelRow, candidate })
        return
      } catch (err) {
        if (!firstError) firstError = err
        const code = err.code || 'PROVIDER_HTTP_ERROR'
        this.exitPool?.report(candidate.exit, { ok: false, status: err.status, retryAfter: err.retryAfter, code })
        this.credentialPool?.report(candidate.credential, { ok: false, status: err.status, retryAfter: err.retryAfter })
        this.probe?.record(model, err.status, err.message, err.retryAfter)
        if (['QUOTA', 'RATE_LIMIT', 'FINGERPRINT_REJECTED', 'REGION_BLOCKED', 'MODEL_DEPRECATED', 'UPGRADE_REQUIRED', 'TRANSPORT'].includes(code)) {
          this.onQuotaError?.({ model, provider, status: err.status, retryAfter: err.retryAfter, code })
          continue
        }
        throw err
      }
    }
    throw firstError || makeLlmError('OpenCode: no available candidate', 'TRANSPORT', 0)
  }

  async _candidates(provider, model) {
    const list = []
    const maxAttempts = this.cfg.proxyMaxAttempts || 3
    const exits = this.exitPool ? this.exitPool.candidates(`${provider}:${model}`) : [{ id: 'direct|static', url: 'direct', pool: false, stack: 'direct' }]
    const allowAnonymous = this.cfg.mode === 'free-lane' || this.cfg.mode === 'dual'
    const creds = this.credentialPool
      ? this.credentialPool.candidates(model, { anonymousAllowed: allowAnonymous && provider === this.cfg.freeRoute })
      : [{ kind: provider === this.cfg.freeRoute && allowAnonymous ? 'anonymous' : 'oauth', tier: 'free', label: 'fallback', token: null }]
    for (let i = 0; i < maxAttempts; i++) {
      const exit = exits[i % exits.length]
      const credential = creds[Math.min(i, creds.length - 1)]
      list.push({ exit, credential })
    }
    return list
  }

  async *_attempt(options, { provider, model, sessionKey, isFree, modelRow, candidate }) {
    const body = {
      model,
      messages: normalizeMessages(options.messages, this.cfg.toolResultMaxBytes, {
        compactThinking: this.cfg.compactThinking,
        vision: modelRow ? modelRow.vision : true,
      }),
      stream: true,
      stream_options: { include_usage: true },
    }
    if (options.system) {
      body.messages = [{ role: 'system', content: options.system }, ...body.messages]
    }
    if (options.tools?.length) body.tools = normalizeTools(options.tools)
    if (options.temperature != null) body.temperature = options.temperature
    if (options.maxTokens != null) body.max_completion_tokens = options.maxTokens
    if (options.stopSequences?.length) body.stop = options.stopSequences
    const effort = options.reasoningEffort && options.reasoningEffort !== 'off'
      ? options.reasoningEffort : this.cfg.defaultReasoningEffort
    if (effort && effort !== 'off') body.reasoning_effort = effort

    const auth = await this.authFor(provider)
    const token = candidate.credential.token || auth?.token
    const orgId = auth?.orgId || null
    const useFreeLane = isFree && Boolean(this.freeBridge) && candidate.credential.kind === 'anonymous'

    let headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...attributionHeaders(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }
    if (isFree && this.cfg.sessionAffinity) {
      headers['x-opencode-session'] = this._sessionId(sessionKey)
    } else if (this.cfg.sessionAffinity && provider !== this.cfg.freeRoute) {
      headers['x-opencode-session'] = sessionAffinityId(sessionKey)
    }
    if (provider === this.cfg.accountRoute && orgId) headers['x-org-id'] = orgId

    let response
    try {
      response = useFreeLane
        ? await this.freeBridge.request(options, body, {
          sessionKey,
          exit: candidate.exit,
          sessionId: headers['x-opencode-session'],
        })
        : await this._fetchWithExit(this.endpointFor(provider), {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options.signal,
        }, candidate.exit)
    } catch (err) {
      throw makeLlmError(`OpenCode transport error: ${err.message}`, 'TRANSPORT', 0)
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const retryAfter = response.headers.get('retry-after')
      const classified = useFreeLane
        ? classifyFreeLaneError(response.status, text, retryAfter)
        : { code: classifyError(response.status, text) }
      const err = makeLlmError(
        `OpenCode ${classified.code} (${response.status}): ${text.slice(0, 300)}`,
        classified.code,
        response.status,
      )
      err.retryAfter = retryAfter
      throw err
    }

    // 首字节回放 + 按响应体形状判定 chat / responses / messages。
    const raw = parseSse(readResponse(response))
    const shape = await raw.next()
    let firstText = ''
    if (!shape.done && shape.value?.__shape) firstText = shape.value.__shape
    const protocol = detectWireProtocol(firstText)
    const prepend = (function* () {
      if (firstText) yield firstText
      if (!shape.done && !shape.value?.__shape) yield shape.value
    })()
    let events = normalizeWireEvents(protocol, (function* () {
      yield* prepend
      for (const item of raw) yield item
    })())
    if (useFreeLane) events = this.freeBridge.transformEvents(events)

    let chunks = []
    for await (const chunk of this._withWatchdog(events, this.cfg.firstEventTimeoutMs, this.cfg.streamIdleTimeoutMs, options.signal)) {
      if (chunk.type === 'usage') {
        this.usage?.record({ provider, model, ...chunk.usage })
        this.probe?.record(model, 200, '')
      }
      chunks.push(chunk)
      yield chunk
    }
    // 426 版本过低：刷新 UA 后重试一次
    if (chunks.some((c) => c.type === 'error' && c.code === 'UPGRADE_REQUIRED')) {
      this.cfg.userAgent = 'opencode/latest/2.2.0/cli'
    }
    // 推理截断续写：仅当整轮只有 reasoning 而无可见输出时，关闭工具续写一次。
    if (this.cfg.streamRecovery && needsStreamRecovery(chunks)) {
      const resumed = await this._resume(options, { provider, model, sessionKey, candidate })
      if (resumed) {
        for (const chunk of resumed) yield chunk
      }
    }
  }

  async _resume(options, { provider, model, sessionKey, candidate }) {
    const history = [
      ...(options.messages || []),
      { role: 'assistant', content: '{"tool_calls":[]}' },
      { role: 'user', content: 'Continue your answer directly. Do not call any tools.' },
    ]
    const body = {
      model,
      messages: normalizeMessages(history, this.cfg.toolResultMaxBytes, { compactThinking: this.cfg.compactThinking }),
      stream: true,
      stream_options: { include_usage: true },
    }
    const token = candidate.credential.token || (await this.authFor(provider))?.token
    const response = await this._fetchWithExit(this.endpointFor(provider), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...attributionHeaders(),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'x-opencode-session': this._sessionId(sessionKey),
      },
      body: JSON.stringify(body),
      signal: options.signal,
    }, candidate.exit)
    if (!response.ok) return null
    const events = normalizeWireEvents('chat', parseSse(readResponse(response)))
    const chunks = []
    for await (const chunk of this._withWatchdog(events, this.cfg.firstEventTimeoutMs, this.cfg.streamIdleTimeoutMs, options.signal)) {
      chunks.push(chunk)
    }
    return chunks
  }

  async _fetchWithExit(url, init, exit) {
    if (!exit || exit.stack === 'direct' || exit.stack === 'direct4' || exit.stack === 'direct6') {
      return fetch(url, init)
    }
    try {
      const undici = await import('undici')
      const agent = new undici.ProxyAgent(exit.url)
      return await undici.fetch(url, { ...init, dispatcher: agent })
    } catch (err) {
      if (err?.code === 'ERR_MODULE_NOT_FOUND') {
        throw new Error(`Proxy configured (${exit.stack}) but undici is unavailable: ${err.message}`)
      }
      throw err
    }
  }

  async *_withWatchdog(iterable, firstEventMs, idleMs, signal) {
    const iterator = iterable[Symbol.asyncIterator]()
    let first = true
    while (true) {
      let timer
      const limit = first ? firstEventMs : idleMs
      first = false
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(makeLlmError('OpenCode stream idle timeout', 'TIMEOUT', 504)), limit)
      })
      const onAbort = () => clearTimeout(timer)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const { value, done } = await Promise.race([iterator.next(), timeout])
        if (done) return
        yield value
      } catch (err) {
        if (err?.code === 'TIMEOUT') await iterator.return?.().catch(() => {})
        throw err
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}

export function createAdapterClass(BaseClass) {
  const Base = typeof BaseClass === 'function' ? BaseClass : class {}
  class DshOpencodeFreeAdapter extends Base {
    constructor(args) {
      super()
      this._init(args)
    }
  }
  // 复制适配器方法（显式提供 providerInfo / prepareCall / resolveModel / listModels），
  // 不依赖宿主 LlmAdapter 原型链，也绝不以 .call() 方式调用 ES 类构造器。
  for (const key of Object.getOwnPropertyNames(OpenCodeLlmAdapter.prototype)) {
    if (key === 'constructor') continue
    Object.defineProperty(DshOpencodeFreeAdapter.prototype, key, Object.getOwnPropertyDescriptor(OpenCodeLlmAdapter.prototype, key))
  }
  return DshOpencodeFreeAdapter
}
