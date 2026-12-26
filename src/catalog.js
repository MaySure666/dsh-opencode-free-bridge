// 模型目录发现、多源合并、隐私分级、能力声明与三级回退缓存。
// 优先级：live 目录 ∩ 免费元数据 → 磁盘缓存 → 随包快照。
// 上游免费池会轮换，因此不把线上清单写死；仅保留一份离线兜底快照。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const SNAPSHOT_PATH = join(here, '..', 'data', 'models.snapshot.json')

export const ZERO_RETENTION_MODELS = new Set([
  'deepseek-v4.1-flash-free',
  'hy4-flash-free',
  'hy4.1-flash-free',
])

const FREE_SUFFIX = /-free$/i
const ALIAS_FREE = new Set(['big-pickle'])
const SYSTEM_ONE = new Set(['jev-1.13-free', 'jev-1.14', 'jev-1.16', 'gemini-decision-1', 'gpt-6-luna-decision'])
const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function catalogCachePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'cache', 'opencode-free-models.json')
}

export function isFreeModel(row) {
  if (!row || typeof row.id !== 'string') return false
  if (SYSTEM_ONE.has(row.id)) return false
  if (row.type && row.type !== 'text' && row.type !== 'chat' && row.type !== 'language') return false
  if (row.deprecated === true) return false
  if (FREE_SUFFIX.test(row.id) || ALIAS_FREE.has(row.id)) return true
  const cost = row.cost
  if (cost && typeof cost === 'object') {
    const input = cost.input ?? Number(cost.prompt)
    const output = cost.output ?? Number(cost.completion)
    if (Number(input) === 0 && (output == null || Number(output) === 0)) return true
  }
  const pricing = row.pricing
  if (pricing && Number(pricing.prompt) === 0 && Number(pricing.completion) === 0) return true
  return false
}

export function privacyAllowed(row, policy = 'zero-retention') {
  if (policy === 'all') return true
  if (ZERO_RETENTION_MODELS.has(row.id)) return true
  if (policy === 'balanced') {
    const blob = `${row.description || ''} ${row.name || ''}`.toLowerCase()
    return !/(train|training|logging|collect feedback)/.test(blob)
  }
  return false
}

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' })
}

export function normalizeModelRow(row, meta = {}) {
  const limit = row.limit || {}
  const rawApi = row.api || {}
  const modalities = Array.isArray(limit.modalities)
    ? limit.modalities
    : (Array.isArray(meta.modalities?.input) ? meta.modalities.input : ['text'])
  const reasoning = Boolean(row.reasoning || meta.reasoning || /reason|think/i.test(`${row.id} ${row.name || ''}`))
  const effort = Array.isArray(meta.reasoningOptions?.effort)
    ? meta.reasoningOptions.effort
    : (reasoning ? EFFORT_LADDER : [])
  const context = Number(limit.context || row.context_window || meta.limit?.context || 200_000)
  const maxOutput = Number(limit.output || row.max_output_tokens || meta.limit?.output || 32_768)
  return {
    id: row.id,
    name: row.name || meta.name || row.id,
    description: row.description || meta.description || '',
    context,
    maxOutput,
    modalities,
    vision: modalities.includes('image'),
    reasoning,
    effort,
    api: typeof rawApi === 'string' ? rawApi : (rawApi.name || 'chat_completions'),
    free: true,
    zeroRetention: ZERO_RETENTION_MODELS.has(row.id),
    privacyNote: ZERO_RETENTION_MODELS.has(row.id)
      ? '零留存，不用于训练'
      : '上游可能记录或用于反馈/训练，请见 OpenCode 模型页',
  }
}

export function applyModelPolicy(models, cfg = {}) {
  const allowed = new Set(cfg.allowedModels || [])
  const hidden = new Set(cfg.hiddenModels || [])
  const aliases = cfg.modelAliases || {}
  return models
    .filter((m) => !allowed.size || allowed.has(m.id))
    .filter((m) => !hidden.has(m.id))
    .map((m) => {
      const out = { ...m }
      if (aliases[m.id]) out.displayName = aliases[m.id]
      if (cfg.stripFreeSuffix && FREE_SUFFIX.test(out.id) && out.id !== 'big-pickle') {
        out.publicId = out.id.replace(FREE_SUFFIX, '')
      }
      return out
    })
    .sort((a, b) => naturalCompare(a.displayName || a.name, b.displayName || b.name) || naturalCompare(a.id, b.id))
}

export class ModelCatalog {
  constructor({
    server = 'https://opencode.ai',
    gatewayUrl = '',
    catalogUrl = 'https://models.opencode.ai/api.json',
    modelsDevUrl = 'https://models.dev/api.json',
    cachePath = catalogCachePath(),
    snapshotPath = SNAPSHOT_PATH,
    ttlSeconds = 300,
    timeoutMs = 12000,
    privacyFilter = 'zero-retention',
    policy = {},
    fetchImpl = fetch,
  } = {}) {
    this.server = server.replace(/\/+$/, '')
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, '')
    this.catalogUrl = catalogUrl.replace(/\/+$/, '')
    this.modelsDevUrl = modelsDevUrl.replace(/\/+$/, '')
    this.cachePath = cachePath
    this.snapshotPath = snapshotPath
    this.ttlSeconds = ttlSeconds
    this.timeoutMs = timeoutMs
    this.privacyFilter = privacyFilter
    this.policy = policy
    this.fetch = fetchImpl
    this.models = []
    this.allModels = []
    this.fetchedAt = 0
    this.endpoint = ''
    this._inflight = null
  }

  async loadFromCache() {
    try {
      const cached = JSON.parse(await readFile(this.cachePath, 'utf8'))
      if (Array.isArray(cached.models)) {
        this.models = cached.models
        this.fetchedAt = cached.fetchedAt || 0
        this.endpoint = cached.endpoint || ''
      }
    } catch {
      await this.loadSnapshot()
    }
    return this.models
  }

  async loadSnapshot() {
    try {
      const snap = JSON.parse(await readFile(this.snapshotPath, 'utf8'))
      const rows = Array.isArray(snap.models) ? snap.models : []
      this.models = applyModelPolicy(rows.filter((r) => privacyAllowed(r, this.privacyFilter)), this.policy)
      this.endpoint = 'snapshot'
    } catch { /* 无快照 */ }
    return this.models
  }

  async saveToCache() {
    try {
      await mkdir(dirname(this.cachePath), { recursive: true })
      const tmp = `${this.cachePath}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({
        endpoint: this.endpoint,
        fetchedAt: this.fetchedAt,
        models: this.models,
      }, null, 2))
      await rename(tmp, this.cachePath)
    } catch { /* 缓存不可写时忽略 */ }
  }

  async refresh({ force = false, token = null } = {}) {
    if (!force && this.models.length && Date.now() - this.fetchedAt < this.ttlSeconds * 1000) {
      return this.models
    }
    if (this._inflight) return this._inflight
    this._inflight = this._refreshImpl(token).finally(() => { this._inflight = null })
    return this._inflight
  }

  async _fetchJson(url, headers = {}) {
    const res = await this.fetch(url, {
      headers: { accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) return null
    return res.json()
  }

  async _refreshImpl(token) {
    // 1) 实时免费模型列表：优先本地网关，其次 OpenCode 推理目录。
    const candidates = this.gatewayUrl
      ? [`${this.gatewayUrl}/v1/models`, `${this.server}/inference/v1/models`]
      : [`${this.server}/inference/v1/models`]
    let rows = null
    for (const url of candidates) {
      try {
        const headers = {}
        if (token) headers.authorization = `Bearer ${token}`
        else if (url.startsWith(this.server)) headers.authorization = 'Bearer public'
        const json = await this._fetchJson(url, headers)
        const list = Array.isArray(json) ? json : (json?.data || json?.models || [])
        if (list.length) { rows = list; this.endpoint = url; break }
      } catch { /* 尝试下一个端点 */ }
    }

    // 2) 合并能力/定价元数据（models.opencode.ai、models.dev）。
    let meta = {}
    for (const url of [this.catalogUrl, this.modelsDevUrl]) {
      if (!url || url === this.server) continue
      try {
        const json = await this._fetchJson(url)
        const providers = json?.providers || json || {}
        for (const provider of Object.values(providers)) {
          const models = provider?.models
          if (!models || typeof models !== 'object') continue
          for (const [id, info] of Object.entries(models)) {
            meta[id] = { ...(meta[id] || {}), ...info }
          }
        }
        if (Array.isArray(json?.models)) {
          for (const item of json.models) if (item?.id) meta[item.id] = { ...(meta[item.id] || {}), ...item }
        }
      } catch { /* 元数据不可达时仅用实时列表 */ }
    }

    if (!rows) {
      // 3) 元数据兜底：从零价格条目重建免费列表。
      const fromMeta = Object.entries(meta)
        .filter(([id, info]) => isFreeModel({ id, ...info }))
        .map(([id, info]) => ({ id, ...info }))
      if (fromMeta.length) { rows = fromMeta; this.endpoint = 'metadata' }
    }
    if (!rows) {
      if (this.models.length) return this.models
      return this.loadSnapshot()
    }

    const normalized = rows
      .filter(isFreeModel)
      .filter((r) => privacyAllowed(r, this.privacyFilter))
      .map((r) => normalizeModelRow(r, meta[r.id] || {}))
    if (!normalized.length) {
      if (this.models.length) return this.models
      return this.loadSnapshot()
    }
    this.allModels = normalized
    this.models = applyModelPolicy(normalized, this.policy)
    this.fetchedAt = Date.now()
    await this.saveToCache()
    return this.models
  }

  list() { return this.models }

  find(id) {
    const target = String(id || '')
    return this.models.find((m) => m.id === target || m.publicId === target || `opencode/${m.id}` === target) || null
  }

  groupByAvailability(probe = null) {
    const groups = { available: [], restricted: [], other: [] }
    for (const m of this.models) {
      const state = probe ? probe.stateOf(m.id) : 'unknown'
      if (state === 'available' || state === 'unknown' || state === 'throttled') groups.available.push(m)
      else if (state === 'region-blocked') groups.restricted.push(m)
      else groups.other.push(m)
    }
    return groups
  }
}
