// 插件配置：默认值、校验、凭据引用解析。
// 凭据值永不写入 cordis.patch.yml，只由凭据接缝或环境变量提供。

export const DEFAULT_CONFIG = {
  // dual = 双通道自动降级（匿名 public → 账号 OAuth → 出口轮换 → fallbackChain）
  // official = 仅使用 OpenCode 账号 OAuth / Go / Zen 官方授权模型
  // free-lane = 仅匿名公开免费车道
  mode: 'dual',
  server: 'https://opencode.ai',
  catalogUrl: 'https://models.opencode.ai/api.json',
  modelsDevUrl: 'https://models.dev/api.json',
  route: 'opencode',
  apiKeyEnv: 'OPENCODE_API_KEY',
  accessTokenEnv: 'OPENCODE_ACCESS_TOKEN',
  zenKeysEnv: 'OPENCODE_ZEN_KEYS',
  goKeysEnv: 'OPENCODE_GO_KEYS',
  gatewayPort: 8787,
  gatewayHost: '127.0.0.1',
  gatewayTokenEnv: 'OPENCODE_FREE_GATEWAY_TOKEN',
  freeGatewayUrl: '',
  // zero-retention | balanced | all
  privacyFilter: 'zero-retention',
  catalogTtlSeconds: 300,
  catalogTimeoutMs: 12000,
  // 主动探测（会消耗少量免费额度）；默认关闭，仅被动记录真实请求结果
  activeProbes: false,
  probeIntervalMinutes: 15,
  probeConcurrency: 2,
  exposeRegionModels: false,
  allowedModels: [],
  hiddenModels: [],
  modelAliases: {},
  stripFreeSuffix: false,
  defaultReasoningEffort: '',
  // 首事件超时与空闲看门狗
  firstEventTimeoutMs: 30000,
  streamIdleTimeoutMs: 300000,
  streamRecovery: true,
  // 上下文精简与标题延后
  compactThinking: false,
  deferAutoTitle: true,
  toolResultMaxBytes: 24576,
  sessionAffinity: true,
  sessionTtlMs: 1800000,
  // 出口池
  proxies: ['direct'],
  proxyfile: '',
  proxyStrategy: 'sticky', // sticky | round_robin
  proxyMaxAttempts: 3,
  proxyCooldownBaseMs: 15000,
  proxyCooldownMaxMs: 120000,
  prefer: 'go', // go | zen
  anonymousBackoff: { threshold: 6, baseHours: 1, maxHours: 24 },
  // 自动降级链（逗号分隔，支持 combo 名或 provider/model）
  fallbackChain: '',
  proxyUrl: '',
  userAgent: 'opencode/latest/2.2.0/cli',
}

function parseList(raw, fallback = []) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean)
  if (typeof raw === 'string') return raw.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean)
  return fallback
}

export function normalizeConfig(raw = {}) {
  const mergedRoute = String(raw.route || raw.providerRoute || raw.freeRoute || 'opencode').trim() || 'opencode'
  const cfg = { ...DEFAULT_CONFIG, ...raw, anonymousBackoff: { ...DEFAULT_CONFIG.anonymousBackoff, ...(raw.anonymousBackoff || {}) } }
  cfg.mode = ['dual', 'official', 'free-lane'].includes(cfg.mode) ? cfg.mode : DEFAULT_CONFIG.mode
  cfg.server = String(cfg.server || DEFAULT_CONFIG.server).replace(/\/+$/, '')
  cfg.catalogUrl = String(cfg.catalogUrl || DEFAULT_CONFIG.catalogUrl).replace(/\/+$/, '')
  cfg.modelsDevUrl = String(cfg.modelsDevUrl || DEFAULT_CONFIG.modelsDevUrl).replace(/\/+$/, '')
  cfg.privacyFilter = ['zero-retention', 'balanced', 'all'].includes(cfg.privacyFilter)
    ? cfg.privacyFilter : DEFAULT_CONFIG.privacyFilter
  cfg.proxyStrategy = cfg.proxyStrategy === 'round_robin' ? 'round_robin' : 'sticky'
  cfg.prefer = cfg.prefer === 'zen' ? 'zen' : 'go'
  cfg.proxies = parseList(cfg.proxies, DEFAULT_CONFIG.proxies)
  cfg.allowedModels = parseList(cfg.allowedModels)
  cfg.hiddenModels = parseList(cfg.hiddenModels)
  cfg.modelAliases = cfg.modelAliases && typeof cfg.modelAliases === 'object' ? cfg.modelAliases : {}
  cfg.gatewayPort = Number(cfg.gatewayPort) || DEFAULT_CONFIG.gatewayPort
  cfg.catalogTtlSeconds = Math.max(60, Number(cfg.catalogTtlSeconds) || DEFAULT_CONFIG.catalogTtlSeconds)
  cfg.catalogTimeoutMs = Math.max(1000, Number(cfg.catalogTimeoutMs) || DEFAULT_CONFIG.catalogTimeoutMs)
  cfg.probeIntervalMinutes = Math.max(1, Number(cfg.probeIntervalMinutes) || DEFAULT_CONFIG.probeIntervalMinutes)
  cfg.probeConcurrency = Math.min(8, Math.max(1, Number(cfg.probeConcurrency) || DEFAULT_CONFIG.probeConcurrency))
  cfg.firstEventTimeoutMs = Math.max(1000, Number(cfg.firstEventTimeoutMs) || DEFAULT_CONFIG.firstEventTimeoutMs)
  cfg.streamIdleTimeoutMs = Math.max(10000, Number(cfg.streamIdleTimeoutMs) || DEFAULT_CONFIG.streamIdleTimeoutMs)
  cfg.toolResultMaxBytes = Math.max(1024, Number(cfg.toolResultMaxBytes) || DEFAULT_CONFIG.toolResultMaxBytes)
  cfg.sessionTtlMs = Math.max(60000, Number(cfg.sessionTtlMs) || DEFAULT_CONFIG.sessionTtlMs)
  cfg.proxyMaxAttempts = Math.min(10, Math.max(1, Number(cfg.proxyMaxAttempts) || DEFAULT_CONFIG.proxyMaxAttempts))
  cfg.zenKeys = parseList(cfg.zenKeys || (process.env[cfg.zenKeysEnv] || ''))
  cfg.goKeys = parseList(cfg.goKeys || (process.env[cfg.goKeysEnv] || ''))
  cfg.route = mergedRoute
  // 兼容旧配置字段：合并后免费与账户共用同一个 provider 路由
  cfg.freeRoute = mergedRoute
  cfg.accountRoute = mergedRoute
  return cfg
}

// 解析凭据：环境变量 > DSH 凭据接缝 > 本地 OAuth 缓存。
export async function resolveCredential(ctx, cfg, { oauthStore, allowOAuth = true } = {}) {
  if (process.env[cfg.accessTokenEnv]) {
    return { kind: 'oauth', token: process.env[cfg.accessTokenEnv], source: 'env' }
  }
  if (process.env[cfg.apiKeyEnv]) {
    const key = process.env[cfg.apiKeyEnv]
    if (key !== 'public') return { kind: 'key', token: key, source: 'env' }
  }
  for (const getter of ['getCredential', 'resolveCredential', 'credentials.get']) {
    try {
      const seam = getter.includes('.')
        ? ctx?.[getter.split('.')[0]]?.[getter.split('.')[1]]
        : ctx?.[getter]
      if (typeof seam !== 'function') continue
      const value = await seam.call(ctx, cfg.apiKeyEnv)
      if (value && typeof value === 'string' && value !== 'public') {
        return { kind: 'key', token: value, source: 'dsh-credential-store' }
      }
    } catch { /* 接缝不存在或无权限 */ }
  }
  if (allowOAuth && oauthStore) {
    const token = await oauthStore.getValidToken()
    if (token) return { kind: 'oauth', token, source: 'oauth' }
  }
  return null
}

// 仅输出脱敏状态，供 Web / 原生面板使用，绝不返回 token 或代理密码。
export function credentialStatus(credential) {
  if (!credential) return { configured: false, kind: 'none', source: 'none' }
  return {
    configured: true,
    kind: credential.kind,
    source: credential.source,
    email: credential.email || null,
    orgName: credential.orgName || null,
    expiresAt: credential.expiresAt || null,
  }
}
