// 出口池与多凭据调度：
//   - 代理条目：direct / direct4 / direct6 / http(s) / socks5 / socks5h，支持 #pool 与 pool+ 轮换池写法
//   - 代理健康度与分级冷却（指数退避、尊重 Retry-After）、会话亲和与故障迁移
//   - 多账号/多 Key 池（Zen / Go / OAuth），按偏好与冷却选择
//   - 匿名通道熔断（连续失败达到阈值后暂停通道，1h~24h）
// 所有快照均脱敏：不返回代理密码、Key 或 OAuth token。

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export function parseProxyEntry(input) {
  const raw = String(input || '').trim()
  if (!raw) return null
  let text = raw
  let pool = false
  if (text.startsWith('pool+')) { pool = true; text = text.slice(5) }
  if (text.endsWith('#pool')) { pool = true; text = text.slice(0, -5) }
  const hashIdx = text.indexOf('#pool')
  if (hashIdx > 0) { pool = true; text = text.slice(0, hashIdx) }
  if (/^direct[46]?$/i.test(text)) {
    return { url: text.toLowerCase(), pool: false, stack: text.toLowerCase() }
  }
  if (!/^(https?|socks5h?):\/\//i.test(text)) return null
  return { url: text, pool, stack: 'proxy' }
}

export function redactProxyUrl(url) {
  try {
    const u = new URL(url)
    if (u.username) u.username = '***'
    if (u.password) u.password = '***'
    return u.toString()
  } catch { return String(url || '').replace(/\/\/[^@]+@/, '//***@') }
}

export async function loadProxyFile(path, { read = readFile } = {}) {
  if (!path) return []
  try {
    const text = await read(path, 'utf8')
    return text.split(/\r?\n/)
      .map((line) => line.replace(/(?:^|\s)(?:#|;|\/\/).*$/, '').trim())
      .filter(Boolean)
      .map(parseProxyEntry)
      .filter(Boolean)
  } catch { return [] }
}

function hashKey(str) {
  return createHash('sha256').update(String(str || 'default')).digest('hex')
}

export class ExitPool {
  constructor({
    entries = [], strategy = 'sticky', maxAttempts = 3,
    cooldownBaseMs = 15000, cooldownMaxMs = 120000, now = () => Date.now(),
  } = {}) {
    this.strategy = strategy
    this.maxAttempts = maxAttempts
    this.cooldownBaseMs = cooldownBaseMs
    this.cooldownMaxMs = cooldownMaxMs
    this.now = now
    this.entries = []
    this.states = new Map()
    this.affinity = new Map()
    this.cursor = 0
    this.setEntries(entries)
  }

  setEntries(entries) {
    const seen = new Set()
    this.entries = []
    for (const e of entries) {
      const item = typeof e === 'string' ? parseProxyEntry(e) : e
      if (!item) continue
      const id = `${item.url}|${item.pool ? 'pool' : 'static'}`
      if (seen.has(id)) continue
      seen.add(id)
      this.entries.push({ ...item, id })
      if (!this.states.has(id)) {
        this.states.set(id, { failures: 0, coolingUntil: 0, lastError: null, requests: 0 })
      }
    }
    if (!this.entries.length) {
      this.entries = [{ url: 'direct', pool: false, stack: 'direct', id: 'direct|static' }]
      this.states.set('direct|static', { failures: 0, coolingUntil: 0, lastError: null, requests: 0 })
    }
  }

  isCooling(state) {
    return state.coolingUntil > this.now()
  }

  candidates(sessionKey = 'default') {
    const available = this.entries.filter((e) => !this.isCooling(this.states.get(e.id)))
    const list = available.length ? available : this.entries
    const preferred = this.affinity.get(sessionKey)
    const ordered = []
    if (preferred) {
      const hit = list.find((e) => e.id === preferred)
      if (hit) ordered.push(hit)
    }
    // #pool 条目每次尝试都应换出口；静态出口按策略选择起点后轮转。
    const rest = list.filter((e) => !ordered.includes(e))
    if (this.strategy === 'round_robin' && !ordered.length) {
      const offset = this.cursor++ % rest.length
      return [...rest.slice(offset), ...rest.slice(0, offset)]
    }
    const anchor = ordered.length ? rest.findIndex((e) => e.id === preferred) : -1
    if (anchor > 0) {
      return [...ordered, ...rest.slice(anchor), ...rest.slice(0, anchor)]
    }
    return [...ordered, ...rest]
  }

  select(sessionKey = 'default') {
    const list = this.candidates(sessionKey)
    const chosen = list[0]
    this.affinity.set(sessionKey, chosen.id)
    this.states.get(chosen.id).requests++
    return chosen
  }

  report(entry, { ok = true, status = 0, retryAfter = null, code = '' } = {}) {
    const state = this.states.get(entry?.id)
    if (!state) return
    if (ok) {
      state.failures = 0
      state.coolingUntil = 0
      state.lastError = null
      return
    }
    // #pool 由上游供应商轮换出口，单个请求失败不做静态冷却。
    if (entry.pool) {
      state.failures = Math.min(state.failures + 1, 3)
      return
    }
    state.failures++
    const retryMs = Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : 0
    const backoff = Math.min(
      this.cooldownMaxMs,
      this.cooldownBaseMs * (2 ** Math.min(state.failures - 1, 6)),
    )
    state.coolingUntil = this.now() + Math.max(retryMs, backoff)
    state.lastError = `${status || code}`.slice(0, 80)
  }

  snapshot() {
    return {
      strategy: this.strategy,
      entries: this.entries.map((e) => {
        const s = this.states.get(e.id)
        return {
          url: redactProxyUrl(e.url),
          stack: e.stack,
          pool: e.pool,
          cooling: this.isCooling(s),
          failures: s.failures,
          requests: s.requests,
          lastError: s.lastError,
        }
      }),
    }
  }
}

export class CredentialPool {
  constructor({ cfg, oauthStore = null, now = () => Date.now() } = {}) {
    this.cfg = cfg
    this.oauthStore = oauthStore
    this.now = now
    this.cooldowns = new Map()
    this.affinity = new Map()
  }

  candidates(model, { anonymousAllowed = true } = {}) {
    const list = []
    const backoff = this.cfg.anonymousBackoff || {}
    const anonymousCooling = this._anonymousCoolingUntil
    if (anonymousAllowed && (!anonymousCooling || anonymousCooling <= this.now())) {
      list.push({ kind: 'anonymous', tier: 'free', label: 'public', token: 'public' })
    }
    const keys = this.cfg.prefer === 'zen'
      ? [...(this.cfg.zenKeys || []).map((k) => ({ kind: 'key', tier: 'zen', token: k })),
        ...(this.cfg.goKeys || []).map((k) => ({ kind: 'key', tier: 'go', token: k }))]
      : [...(this.cfg.goKeys || []).map((k) => ({ kind: 'key', tier: 'go', token: k })),
        ...(this.cfg.zenKeys || []).map((k) => ({ kind: 'key', tier: 'zen', token: k }))]
    for (const k of keys) {
      if (!this.isCooling(k)) list.push({ ...k, label: `${k.tier}:key` })
    }
    if (this.oauthStore && this.oauthStore.data?.accounts?.length) {
      list.push({ kind: 'oauth', tier: 'go', label: 'oauth', token: null })
    }
    return list
  }

  isCooling(candidate) {
    const until = this.cooldowns.get(this._id(candidate))
    return until ? until > this.now() : false
  }

  _id(c) {
    return c.kind === 'oauth' ? 'oauth' : `${c.kind}:${c.tier}:${c.label}`
  }

  report(candidate, { ok = true, retryAfter = null, status = 0 } = {}) {
    if (ok) {
      this.cooldowns.delete(this._id(candidate))
      if (candidate.kind === 'anonymous') this._anonymousFailures = 0
      return
    }
    const retryMs = Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : 0
    const wait = Math.max(retryMs, status === 429 ? 60_000 : 15_000)
    this.cooldowns.set(this._id(candidate), this.now() + Math.min(wait, 24 * 3600_000))
    if (candidate.kind === 'anonymous') {
      const b = this.cfg.anonymousBackoff || {}
      this._anonymousFailures = (this._anonymousFailures || 0) + 1
      if (b.threshold && this._anonymousFailures >= b.threshold) {
        const hours = Math.min(b.maxHours || 24, (b.baseHours || 1) * (2 ** (this._anonymousFailures - b.threshold)))
        this._anonymousCoolingUntil = this.now() + hours * 3600_000
      }
    }
  }

  snapshot() {
    return {
      activeAnonymousCooling: Boolean(this._anonymousCoolingUntil && this._anonymousCoolingUntil > this.now()),
      anonymousFailures: this._anonymousFailures || 0,
      coolingCount: [...this.cooldowns.values()].filter((v) => v > this.now()).length,
    }
  }
}
