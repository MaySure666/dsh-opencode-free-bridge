// 轻量免费车道桥接 + 本地 OpenAI 兼容网关。
//
// 目标：不安装 OpenCode 本地客户端（无需 Bun + 完整 CLI 依赖树）。
// 三种由轻到重的线协议传输方式：
//   node        —— 零外部二进制，Node fetch + 应用层整形（门禁收紧时可能被拒）
//   utls-bridge —— 一跳 uTLS 轻量桥（单个静态二进制，如 opencode2api），复刻 Bun ClientHello
//   external    —— 复用用户已运行的网关地址（如 http://127.0.0.1:8000）
// 默认 auto：优先 external / 本机已存在的单二进制桥，否则 node 整形并给出诊断。

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { access } from 'node:fs/promises'
import { applyFreeLaneProfile, transformToolNamesInEvents } from './wire-profile.js'

export class FreeLaneBridge {
  constructor({ cfg, logger = console } = {}) {
    this.cfg = cfg
    this.logger = logger
    this.child = null
    this.baseUrl = cfg.freeGatewayUrl || ''
    this.transport = 'node'
    this.sessions = new Map()
  }

  async start({ binary = '', mode = 'auto' } = {}) {
    if (this.cfg.freeGatewayUrl) {
      const ok = await this.healthCheck(this.cfg.freeGatewayUrl)
      if (!ok) throw new Error(`External free-lane gateway unreachable: ${this.cfg.freeGatewayUrl}`)
      this.transport = 'external'
      this.baseUrl = this.cfg.freeGatewayUrl.replace(/\/+$/, '')
      return this.info()
    }
    const candidates = [binary, process.env.OPENCODE2API_BIN, 'opencode2api'].filter(Boolean)
    if (mode !== 'node') {
      for (const bin of candidates) {
        if (await this._exists(bin)) {
          const port = this.cfg.gatewayPort
          this.baseUrl = `http://${this.cfg.gatewayHost}:${port}`
          if (await this.healthCheck(this.baseUrl)) {
            this.transport = 'utls-bridge'
            return this.info()
          }
          this._spawn(bin, port)
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 250))
            if (await this.healthCheck(this.baseUrl)) {
              this.transport = 'utls-bridge'
              return this.info()
            }
          }
          this.stop()
          break
        }
      }
    }
    this.transport = 'node'
    this.baseUrl = `${this.cfg.server}/inference/v1`
    return this.info()
  }

  async _exists(bin) {
    try { await access(bin); return true } catch {
      if (bin.includes('/') || bin.includes('\\')) return false
      const { execFileSync } = await import('node:child_process')
      try { execFileSync('which', [bin], { stdio: 'ignore' }); return true } catch { return false }
    }
  }

  _spawn(bin, port) {
    this.child = spawn(bin, ['-port', String(port), '-password', 'dsh-local'], { stdio: 'ignore' })
    this.child.on('exit', () => { this.child = null })
  }

  stop() {
    if (this.child) { this.child.kill('SIGTERM'); this.child = null }
  }

  async healthCheck(base) {
    try {
      const res = await fetch(`${base.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(1500) })
      return res.ok
    } catch { return false }
  }

  info() {
    return {
      transport: this.transport,
      baseUrl: this.baseUrl,
      requiresOpenCodeCli: false,
      health: this.transport === 'node' ? 'application-layer-profile' : 'ok',
    }
  }

  chatCompletionsUrl() {
    if (this.transport === 'utls-bridge' || this.transport === 'external') {
      return `${this.baseUrl}/v1/chat/completions`
    }
    return `${this.baseUrl}/chat/completions`
  }

  modelsUrl() {
    if (this.transport === 'utls-bridge' || this.transport === 'external') {
      return `${this.baseUrl}/v1/models`
    }
    return `${this.cfg.server}/inference/v1/models`
  }

  async request(options, body, { sessionKey = 'default', rotateSession = false, exit = null, sessionId = '' } = {}) {
    let finalBody = { ...body }
    let headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': this.cfg.userAgent,
    }
    if (this.transport !== 'node') {
      headers.authorization = options.token ? `Bearer ${options.token}` : 'Bearer public'
    } else {
      if (!rotateSession || !this.sessions.has(sessionKey)) {
        this.sessions.set(sessionKey, { id: sessionId || undefined, project: undefined })
      }
      const s = this.sessions.get(sessionKey)
      const profile = applyFreeLaneProfile(finalBody, {
        cwd: options.cwd || '/workspace',
        model: body.model,
        sessionId: sessionId || s.id,
        projectId: s.project,
        userAgent: this.cfg.userAgent,
      })
      finalBody = profile.body
      headers = { ...headers, ...profile.headers }
      this.sessions.set(sessionKey, { id: profile.sessionId, project: profile.projectId })
    }
    const init = {
      method: 'POST',
      headers,
      body: JSON.stringify(finalBody),
      signal: options.signal,
    }
    if (exit && !['direct', 'direct4', 'direct6'].includes(exit.stack)) {
      try {
        const undici = await import('undici')
        return await undici.fetch(this.chatCompletionsUrl(), { ...init, dispatcher: new undici.ProxyAgent(exit.url) })
      } catch {
        // 无 undici 时退回直连，由上层记录诊断
      }
    }
    return fetch(this.chatCompletionsUrl(), init)
  }

  transformEvents(events) {
    return this.transport === 'node' ? transformToolNamesInEvents(events) : events
  }
}

// 本地 OpenAI 兼容网关：让同机其它工具也能复用这条车道，默认只绑回环地址。
export class LocalOpenAiGateway {
  constructor({ cfg, bridge, catalog, adapter, logger = console } = {}) {
    this.cfg = cfg
    this.bridge = bridge
    this.catalog = catalog
    this.adapter = adapter
    this.logger = logger
    this.server = null
    this.tokenHash = null
    this.tokenPlaintext = null
  }

  ensureToken() {
    const envToken = process.env[this.cfg.gatewayTokenEnv]
    const token = envToken || `ocf_${randomBytes(24).toString('hex')}`
    this.tokenHash = createHash('sha256').update(token).digest('hex')
    this.tokenPlaintext = envToken ? null : token
    return this.tokenPlaintext
  }

  _authorized(req) {
    const auth = req.headers.authorization || ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!token || !this.tokenHash) return false
    return createHash('sha256').update(token).digest('hex') === this.tokenHash
  }

  async start() {
    if (this.server) return
    const { createServer } = await import('node:http')
    this.ensureToken()
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url, `http://${this.cfg.gatewayHost}`)
      if (!this._authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid gateway token' } }))
        return
      }
      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/health')) {
        const models = await this.catalog.refresh().catch(() => this.catalog.list())
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          object: 'list',
          data: models.map((m) => ({ id: m.id, object: 'model', owned_by: 'opencode' })),
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
          res.writeHead(400); res.end('bad json'); return
        }
        const messages = body.messages || []
        const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
        const rest = messages.filter((m) => m.role !== 'system')
        const wantStream = body.stream !== false
        if (wantStream) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const out = []
        try {
          for await (const chunk of this.adapter.stream({
            provider: this.cfg.freeRoute,
            model: body.model,
            messages: rest,
            system,
            tools: body.tools?.map((t) => ({
              name: t.function?.name || t.name,
              description: t.function?.description || t.description,
              parameters: t.function?.parameters || t.parameters,
            })),
            temperature: body.temperature,
            maxTokens: body.max_completion_tokens || body.max_tokens,
            reasoningEffort: body.reasoning_effort,
          })) {
            if (chunk.type === 'text-delta') {
              const frame = { choices: [{ index: 0, delta: { content: chunk.text } }] }
              out.push(frame)
              if (wantStream) res.write(`data: ${JSON.stringify(frame)}\n\n`)
            } else if (chunk.type === 'reasoning-delta') {
              const frame = { choices: [{ index: 0, delta: { reasoning_content: chunk.text } }] }
              out.push(frame)
              if (wantStream) res.write(`data: ${JSON.stringify(frame)}\n\n`)
            } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
              const frame = { choices: [{ index: 0, delta: { tool_calls: [{
                id: chunk.block.id, type: 'function',
                function: { name: chunk.block.name, arguments: chunk.block.arguments },
              }] } }] }
              out.push(frame)
              if (wantStream) res.write(`data: ${JSON.stringify(frame)}\n\n`)
            } else if (chunk.type === 'usage') {
              const frame = { choices: [], usage: { prompt_tokens: chunk.usage.inputTokens, completion_tokens: chunk.usage.outputTokens } }
              out.push(frame)
              if (wantStream) res.write(`data: ${JSON.stringify(frame)}\n\n`)
            } else if (chunk.type === 'finish') {
              const frame = { choices: [{ index: 0, finish_reason: chunk.reason?.kind === 'tool-calls' ? 'tool_calls' : 'stop' }] }
              out.push(frame)
              if (wantStream) {
                res.write(`data: ${JSON.stringify(frame)}\n\n`)
                res.write('data: [DONE]\n\n')
                res.end()
              } else {
                res.writeHead(200, { 'content-type': 'application/json' })
                const content = out.filter((f) => f.choices?.[0]?.delta?.content).map((f) => f.choices[0].delta.content).join('')
                const reasoning = out.filter((f) => f.choices?.[0]?.delta?.reasoning_content).map((f) => f.choices[0].delta.reasoning_content).join('')
                const toolCalls = out.filter((f) => f.choices?.[0]?.delta?.tool_calls).map((f) => f.choices[0].delta.tool_calls[0])
                const usage = out.find((f) => f.usage)?.usage || { prompt_tokens: 0, completion_tokens: 0 }
                res.end(JSON.stringify({
                  id: `chatcmpl_${randomBytes(8).toString('hex')}`,
                  object: 'chat.completion',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [{ index: 0, message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: chunk.reason?.kind === 'tool-calls' ? 'tool_calls' : 'stop' }],
                  usage,
                }))
              }
            }
          }
          if (wantStream) res.end()
        } catch (err) {
          if (wantStream) res.end(`data: ${JSON.stringify({ error: { message: err.message, code: err.code } })}\n\n`)
          else if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: err.message, code: err.code } })) }
          else res.end()
        }
        return
      }
      res.writeHead(404); res.end('not found')
    })
    await new Promise((resolve) => this.server.listen(this.cfg.gatewayPort + 1, this.cfg.gatewayHost, resolve))
  }

  async stop() {
    if (this.server) await new Promise((r) => this.server.close(r))
    this.server = null
  }
}
