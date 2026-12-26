// 本地用量统计、429 冷却窗口与额度重置时间。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function usagePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'cache', 'opencode-free-usage.json')
}

export function formatCompact(n) {
  const num = Number(n) || 0
  for (const [unit, base] of [['T', 1e12], ['B', 1e9], ['M', 1e6], ['K', 1e3]]) {
    if (num >= base) return `${(num / base).toFixed(1)}${unit}`
  }
  return String(num)
}

export class UsageTracker {
  constructor({ path = usagePath() } = {}) {
    this.path = path
    this.data = { days: {}, cooldowns: {} }
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        this.data = { days: parsed.days || {}, cooldowns: parsed.cooldowns || {} }
      }
    } catch { /* 无历史 */ }
    return this.data
  }

  async save() {
    await mkdir(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(this.data, null, 2))
    await rename(tmp, this.path)
  }

  async record({ provider = 'opencode-free', model, channel = 'anonymous', inputTokens = 0, outputTokens = 0 }) {
    await this.load()
    const day = new Date().toISOString().slice(0, 10)
    const bucket = this.data.days[day] || (this.data.days[day] = { requests: 0, inputTokens: 0, outputTokens: 0, models: {}, channels: {} })
    bucket.requests += 1
    bucket.inputTokens += inputTokens
    bucket.outputTokens += outputTokens
    const m = bucket.models[model] || (bucket.models[model] = { requests: 0, inputTokens: 0, outputTokens: 0 })
    m.requests += 1
    m.inputTokens += inputTokens
    m.outputTokens += outputTokens
    bucket.channels = bucket.channels || {}
    bucket.channels[channel] = (bucket.channels[channel] || 0) + 1
    await this.save()
  }

  async markQuotaError({ provider, model, status, retryAfter }) {
    await this.load()
    const seconds = Number(retryAfter)
    const waitMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000
    const until = Date.now() + waitMs
    this.data.cooldowns[`${provider}/${model}`] = until
    await this.save()
    return { until, waitMs }
  }

  isCoolingDown(provider, model) {
    const until = this.data.cooldowns[`${provider}/${model}`]
    return until ? until > Date.now() : false
  }

  summary(days = 7) {
    const keys = Object.keys(this.data.days).sort().slice(-days)
    const totals = { requests: 0, inputTokens: 0, outputTokens: 0 }
    for (const k of keys) {
      const d = this.data.days[k]
      totals.requests += d.requests
      totals.inputTokens += d.inputTokens
      totals.outputTokens += d.outputTokens
    }
    const cooldowns = Object.fromEntries(
      Object.entries(this.data.cooldowns)
        .filter(([, until]) => until > Date.now())
        .map(([k, until]) => [k, new Date(until).toISOString()]),
    )
    return {
      days: keys.map((k) => ({ date: k, ...this.data.days[k] })),
      totals,
      compact: {
        inputTokens: formatCompact(totals.inputTokens),
        outputTokens: formatCompact(totals.outputTokens),
      },
      cooldowns,
    }
  }
}
