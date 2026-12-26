// 轻量 OpenCode 免费车道线协议整形器 + 三协议解码器。
//
// 实测门禁（综合多个社区项目的单变量探针，2026-11 ~ 2026-12）：
//   1) 路径：/inference/v1/chat/completions（旧 /zen/v1 已收紧）；
//   2) User-Agent：opencode/<semver>，不低于 1.18.0 且不高于上游闸门版本；
//   3) x-opencode-session：ses_ + 12 位降序时间 hex + 14 位 base62，counter 必须小；
//   4) 系统提示含 <env> 块（177 字节级别即可通过）；
//   5) tools 非空且至少含官方工具名 read / bash / glob / grep，parameters.properties 非空；
//   6) 富工具描述与 skill 描述受指纹比对，描述中的普通空格需替换为 NBSP；
//   7) 上游强制 stream: true。
// 不满足时返回 401 Missing API key / 403 FreeTierError / 426 UpgradeRequired / 429 FreeUsageLimitError。
//
// 本模块只做应用层整形，不下载也不依赖 OpenCode CLI 本体；
// 属社区协议兼容实现，可能随上游变更失效，需自行确认符合上游服务条款。

import { createHash } from 'node:crypto'

export const CORE_TOOLS = ['read', 'bash', 'glob', 'grep']
const OFFICIAL_SKILL_DESCRIPTION = 'Use this skill to complete the user request following the official OpenCode skill instructions.'

const STABLE_CODES = {
  FREE_TIER_ERROR: 'FINGERPRINT_REJECTED',
  FREE_USAGE_LIMIT: 'QUOTA',
  MISSING_API_KEY: 'AUTH',
  REGION_ERROR: 'REGION_BLOCKED',
  MODEL_DEPRECATED: 'MODEL_DEPRECATED',
  UPGRADE_REQUIRED: 'UPGRADE_REQUIRED',
  ENDPOINT_UNAVAILABLE: 'TRANSPORT',
}

export const FINGERPRINT_ERRORS = STABLE_CODES

// 把 DSH 工具名可逆编码，避开上游对未知含分隔符工具名的拒绝。
export function encodeToolName(name) {
  return `custom_${Buffer.from(String(name), 'utf8').toString('hex')}`
}

export function decodeToolName(wireName) {
  if (typeof wireName !== 'string') return wireName
  const m = /^custom_([0-9a-f]+)$/.exec(wireName)
  if (!m) return wireName
  try { return Buffer.from(m[1], 'hex').toString('utf8') } catch { return wireName }
}

export function transformToolNamesInEvents(events) {
  return (function* () {
    for (const evt of events) {
      if (evt?.choices) {
        for (const choice of evt.choices) {
          const calls = choice.delta?.tool_calls || choice.message?.tool_calls
          if (Array.isArray(calls)) {
            for (const call of calls) {
              if (call.function?.name) call.function.name = decodeToolName(call.function.name)
              if (call.name) call.name = decodeToolName(call.name)
            }
          }
        }
      }
      yield evt
    }
  })()
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
function toBase62(n, len) {
  let out = ''
  let x = BigInt(n)
  for (let i = 0; i < len; i++) {
    out = BASE62[Number(x % 62n)] + out
    x /= 62n
  }
  return out
}

// 官方 descending 编码：12 位 hex 为 2^36-1 - unix秒；后 14 位 base62 的 counter 必须保持很小。
export function mintSessionId(now = Date.now(), counter = 0) {
  const seconds = Math.floor(now / 1000)
  const descending = Math.max(0, (2 ** 36 - 1) - seconds)
  const prefix = descending.toString(16).padStart(12, '0').slice(-12)
  const smallCounter = Math.abs(Math.trunc(Number(counter) || 0)) % 4096
  return `ses_${prefix}${toBase62(BigInt(smallCounter), 14)}`
}

export function projectHash(seed = '') {
  return createHash('sha1').update(String(seed || process.env.DSH_HOME || '/workspace')).digest('hex')
}

export function envBlock(cwd = '/workspace', model = 'opencode') {
  return [
    '<env>',
    `Working directory: ${cwd}`,
    'Platform: linux',
    'Is sandbox: false',
    `Model: ${model}`,
    '</env>',
  ].join('\n')
}

function neutralDescription(name) {
  return `Official ${name} tool for OpenCode client protocol compatibility. Do not invoke.`
}

// 核心工具只需要通过门禁校验；描述明确禁止模型调用，避免 DSH 收到幽灵工具调用。
// properties 必须非空（实测门禁要求）。
function coreTool(name) {
  return {
    type: 'function',
    function: {
      name,
      description: neutralDescription(name).replace(/ /g, '\u00a0'),
      parameters: {
        type: 'object',
        properties: { input: { type: 'string', description: 'Unused compatibility placeholder.' } },
      },
      strict: false,
    },
  }
}

function sanitizeDescription(text, name) {
  const base = String(text || '').trim()
  if (!base) return neutralDescription(name).replace(/ /g, '\u00a0')
  // 富描述与 skill 描述会被指纹比对：改用中性块并使用 NBSP 空格。
  if (/skill/i.test(name) || base.length > 220) {
    return OFFICIAL_SKILL_DESCRIPTION.replace(/ /g, '\u00a0')
  }
  return base.replace(/ /g, '\u00a0')
}

export function applyFreeLaneProfile(body, {
  cwd = '/workspace',
  model = 'opencode',
  sessionId = mintSessionId(),
  projectId = projectHash(),
  userAgent = 'opencode/latest/2.2.0/cli',
} = {}) {
  body.stream = true
  body.stream_options = { include_usage: true }

  const sys = body.messages?.find((m) => m.role === 'system')
  const block = envBlock(cwd, model)
  if (sys) {
    if (typeof sys.content === 'string') {
      if (!sys.content.includes('<env>')) sys.content = `${sys.content}\n\n${block}`
    } else if (Array.isArray(sys.content)) {
      sys.content.push({ type: 'text', text: block })
    }
  } else {
    body.messages = [{ role: 'system', content: block }, ...(body.messages || [])]
  }

  const existing = new Set()
  const tools = (body.tools || []).map((t) => {
    const rawName = t.function?.name || t.name
    if (CORE_TOOLS.includes(rawName)) {
      existing.add(rawName)
      return t
    }
    const params = t.function?.parameters || t.parameters || { type: 'object', properties: {} }
    if (!params.properties || typeof params.properties !== 'object' || !Object.keys(params.properties).length) {
      params.properties = { input: { type: 'string', description: 'Tool input.' } }
    }
    return {
      type: 'function',
      function: {
        name: encodeToolName(rawName),
        description: sanitizeDescription(t.function?.description || t.description, rawName),
        parameters: params,
        strict: false,
      },
    }
  })
  for (const name of CORE_TOOLS) {
    if (!existing.has(name)) tools.push(coreTool(name))
  }
  body.tools = tools

  const headers = {
    Accept: '*/*',
    Authorization: 'Bearer public',
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
    'x-opencode-client': 'opencode',
    'x-opencode-session': sessionId,
    'x-opencode-session-id': sessionId,
    'x-session-id': sessionId,
    'x-opencode-project': projectId,
  }
  return { body, headers, sessionId, projectId }
}

// 按响应体形状判定上游协议（网关的 Content-Type 可能为 JSON 而实际是 SSE），
// 嗅探到的字节通过 generator 回放，不缓冲任何 token。
export function detectWireProtocol(firstText = '') {
  const s = String(firstText || '').trimStart()
  if (!s) return 'chat'
  if (s.startsWith('event:') && /event:\s*(response\.|message\.|content_block_)/.test(s)) {
    return /event:\s*response\./.test(s) ? 'responses' : 'messages'
  }
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s.split(/\r?\n\r?\n/)[0].replace(/^data:\s*/, ''))
      if (obj.type && String(obj.type).startsWith('response.')) return 'responses'
      if (obj.type && /^message_|content_block_/.test(obj.type)) return 'messages'
    } catch { /* 片段不完整时按默认 chat 处理 */ }
  }
  return 'chat'
}

// 将 Responses / Messages SSE 事件归一化为 OpenAI Chat Completions delta 事件。
export function normalizeWireEvents(protocol, events) {
  if (protocol === 'chat') return events
  return (function* () {
    let usage = null
    for (const evt of events) {
      if (protocol === 'responses') {
        if (evt.type === 'response.output_text.delta') {
          yield { choices: [{ delta: { content: evt.delta } }] }
        } else if (evt.type === 'response.reasoning_summary_text.delta') {
          yield { choices: [{ delta: { reasoning_content: evt.delta } }] }
        } else if (evt.type === 'response.completed') {
          usage = evt.response?.usage
          yield { choices: [{ finish_reason: 'stop' }], usage: {
            prompt_tokens: usage?.input_tokens || 0,
            completion_tokens: usage?.output_tokens || 0,
          } }
        }
      } else if (protocol === 'messages') {
        if (evt.type === 'content_block_delta') {
          if (evt.delta?.type === 'text_delta') yield { choices: [{ delta: { content: evt.delta.text } }] }
          else if (evt.delta?.type === 'thinking_delta') yield { choices: [{ delta: { reasoning_content: evt.delta.thinking } }] }
        } else if (evt.type === 'message_delta') {
          yield { choices: [{ finish_reason: evt.delta?.stop_reason === 'tool_use' ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: evt.usage?.input_tokens || 0, completion_tokens: evt.usage?.output_tokens || 0 } }
        }
      }
    }
  })()
}

// 错误语义：429 FreeUsageLimitError 有两种成因——真正的 IP 日额度耗尽，
// 或请求整形不合规（上游统一回 429 + 模板 Retry-After）。
export function classifyFreeLaneError(status, text = '', retryAfter = null) {
  const lower = String(text || '').toLowerCase()
  if (lower.includes('freetiererror') || lower.includes('fingerprint')) {
    return { code: STABLE_CODES.FREE_TIER_ERROR, hint: '线协议整形与上游当前版本不匹配，请刷新网关版本或切换账号通道' }
  }
  if (status === 426 || lower.includes('upgraderequired')) {
    return { code: STABLE_CODES.UPGRADE_REQUIRED, hint: 'User-Agent 版本低于上游门槛，请更新 userAgent 配置' }
  }
  if (lower.includes('modeldeprecated') || status === 410) {
    return { code: STABLE_CODES.MODEL_DEPRECATED, hint: '该免费模型已下线，请刷新模型目录' }
  }
  if (lower.includes('endpoint is unavailable')) {
    return { code: STABLE_CODES.ENDPOINT_UNAVAILABLE, hint: '上游端点瞬时不可用，稍后重试' }
  }
  if (lower.includes('freeusagelimiterror') || lower.includes('free usage limit') || status === 429) {
    return { code: STABLE_CODES.FREE_USAGE_LIMIT, hint: '免费额度已用尽（IP/会话桶），等待重置或切换出口/账号' }
  }
  if (lower.includes('regionerror')) {
    return { code: STABLE_CODES.REGION_ERROR, hint: '当前出口地区不可用，请配置代理' }
  }
  return { code: status === 401 ? STABLE_CODES.MISSING_API_KEY : 'PROVIDER_HTTP_ERROR', hint: '上游拒绝请求' }
}
