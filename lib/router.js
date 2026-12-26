// 自动降级链：免费池限流/指纹失效时，按优先级切换到下一个候选模型或账号通道。

export function parseChain(input) {
  if (!input) return []
  return String(input)
    .split(/[,>\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((token) => {
      const [provider, ...rest] = token.split('/')
      return rest.length ? { provider, model: rest.join('/') } : { provider: null, model: token }
    })
}

export function defaultChain(cfg, catalog) {
  const free = catalog.list()[0]
  const route = cfg.route || cfg.freeRoute
  return [
    ...(free ? [{ provider: route, model: free.id }] : []),
    { provider: route, model: 'deepseek-v4.1-flash' },
  ]
}

export class FallbackRouter {
  constructor({ cfg, catalog, usage }) {
    this.cfg = cfg
    this.catalog = catalog
    this.usage = usage
  }

  nextCandidate({ provider, model, code }) {
    if (!['QUOTA', 'RATE_LIMIT', 'FINGERPRINT_REJECTED', 'MODEL_UNAVAILABLE', 'MODEL_DEPRECATED', 'REGION_BLOCKED', 'UPGRADE_REQUIRED'].includes(code)) {
      return null
    }
    const chain = parseChain(this.cfg.fallbackChain)
    const flat = chain.length ? chain : defaultChain(this.cfg, this.catalog)
    const currentKey = `${provider || ''}/${model || ''}`
    const idx = flat.findIndex((c) => `${c.provider || ''}/${c.model || ''}` === currentKey)
    const candidates = idx >= 0 ? flat.slice(idx + 1) : flat
    for (const c of candidates) {
      const p = c.provider || this.cfg.route || this.cfg.freeRoute
      if (!this.usage.isCoolingDown(p, c.model)) return { provider: p, model: c.model }
    }
    return null
  }
}
