// 模型可用性探测与被动状态追踪。
// 主动探测会发送真实推理请求并消耗少量免费额度，默认关闭；
// 被动追踪只记录业务请求返回的状态，不额外消耗额度。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const PROBE_STATES = ['available', 'region-blocked', 'unavailable', 'throttled', 'unknown']

export function probePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'cache', 'opencode-free-probes.json')
}

export function classifyProbeResult(status = 0, body = '', retryAfter = null) {
  const text = String(body || '').toLowerCase()
  if (status >= 200 && status < 300) return 'available'
  if (status === 410 || text.includes('modeldeprecated') || text.includes('does not exist')) return 'unavailable'
  if (status === 429 || text.includes('freeusagelimiterror') || text.includes('usage limit')) {
    return { state: 'throttled', retryAfter: retryAfter ? Number(retryAfter) * 1000 : 0 }
  }
  if (status === 403 && (text.includes('regionerror') || text.includes('region'))) return 'region-blocked'
  if (status === 403 && text.includes('freetiererror')) return 'unknown' // 指纹问题，不是模型不可用
  if (status === 401 || status === 403) return 'unavailable'
  if (status >= 500) return 'unknown' // 5xx 绝不降级模型
  return 'unknown'
}

export class ModelProbe {
  constructor({ send = null, concurrency = 2, intervalMinutes = 15, cachePath = probePath(), now = () => Date.now() } = {}) {
    this.send = send
    this.concurrency = concurrency
    this.intervalMs = intervalMinutes * 60_000
    this.cachePath = cachePath
    this.now = now
    this.states = new Map()
    this.lastRun = 0
    this.backoff = 0
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.cachePath, 'utf8'))
      for (const [id, row] of Object.entries(data.states || {})) this.states.set(id, row)
      this.lastRun = data.lastRun || 0
    } catch { /* 无缓存 */ }
    return this.states
  }

  async save() {
    try {
      await mkdir(dirname(this.cachePath), { recursive: true })
      const tmp = `${this.cachePath}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({
        lastRun: this.lastRun,
        states: Object.fromEntries(this.states),
      }, null, 2))
      await rename(tmp, this.cachePath)
    } catch { /* 缓存不可写时忽略 */ }
  }

  record(id, status, body, retryAfter) {
    const result = classifyProbeResult(status, body, retryAfter)
    const state = typeof result === 'string' ? result : result.state
    const retryMs = typeof result === 'string' ? 0 : result.retryAfter
    this.states.set(id, {
      state,
      retryAfterMs: retryMs,
      checkedAt: this.now(),
      latencyMs: 0,
    })
    return this.states.get(id)
  }

  stateOf(id) {
    const row = this.states.get(id)
    if (!row) return 'unknown'
    if (row.state === 'throttled' && row.retryAfterMs && row.checkedAt + row.retryAfterMs <= this.now()) {
      return 'unknown'
    }
    return row.state
  }

  // 并发受控的探测轮次；出口变化时调用 shouldReprobe() 可立即重探。
  async probeAll(models, { onUpdate = null } = {}) {
    if (!this.send || !models.length) return this.summary()
    if (this.backoff && this.now() < this.backoff) return this.summary()
    const queue = [...models]
    const workers = Array.from({ length: Math.min(this.concurrency, queue.length) }, async () => {
      while (queue.length) {
        const model = queue.shift()
        const started = this.now()
        try {
          const res = await this.send(model)
          const row = this.record(model.id, res.status, res.body, res.retryAfter)
          row.latencyMs = this.now() - started
        } catch {
          this.states.set(model.id, { state: 'unknown', checkedAt: this.now(), latencyMs: this.now() - started })
        }
        onUpdate?.(model.id, this.stateOf(model.id))
      }
    })
    await Promise.all(workers)
    this.lastRun = this.now()
    const results = models.map((m) => this.stateOf(m.id))
    if (results.every((s) => s === 'throttled')) {
      this.backoff = this.now() + Math.min(60 * 60_000, 60_000 * (2 ** Math.min(6, Math.floor((this.now() - this.lastRun) / 60000))))
    } else {
      this.backoff = 0
    }
    await this.save()
    return this.summary()
  }

  shouldReprobe() {
    return this.now() - this.lastRun >= this.intervalMs
  }

  summary() {
    const byState = { available: 0, 'region-blocked': 0, unavailable: 0, throttled: 0, unknown: 0 }
    for (const id of this.states.keys()) byState[this.stateOf(id)]++
    return { byState, lastRun: this.lastRun, total: this.states.size }
  }
}
