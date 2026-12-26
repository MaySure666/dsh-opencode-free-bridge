// @opencode-free/dsh-opencode-free-bridge —— Host 半侧入口。
// 零运行时依赖（代理模式按需使用宿主自带 undici），纯 Cordis 挂载，
// 不修改 DSH 内核，也不安装 OpenCode 客户端。

import { normalizeConfig, resolveCredential, credentialStatus } from './config.js'
import { OpenCodeOAuthStore, authCachePath } from './auth.js'
import { ModelCatalog, catalogCachePath } from './catalog.js'
import { UsageTracker, usagePath } from './usage.js'
import { FreeLaneBridge, LocalOpenAiGateway } from './gateway.js'
import { OpenCodeLlmAdapter, createAdapterClass } from './adapter.js'
import { FallbackRouter } from './router.js'
import { ExitPool, CredentialPool, loadProxyFile } from './pool.js'
import { ModelProbe, probePath } from './probe.js'

export const name = 'opencode-free-bridge'
export const inject = ['llm']

export const Config = {
  mode: 'dual',
  server: 'https://opencode.ai',
  catalogUrl: 'https://models.opencode.ai/api.json',
  modelsDevUrl: 'https://models.dev/api.json',
  freeRoute: 'opencode-free',
  accountRoute: 'opencode-account',
  apiKeyEnv: 'OPENCODE_API_KEY',
  accessTokenEnv: 'OPENCODE_ACCESS_TOKEN',
  gatewayPort: 8787,
  gatewayHost: '127.0.0.1',
  freeGatewayUrl: '',
  privacyFilter: 'zero-retention',
  catalogTtlSeconds: 300,
  activeProbes: false,
  probeIntervalMinutes: 15,
  exposeRegionModels: false,
  allowedModels: [],
  hiddenModels: [],
  modelAliases: {},
  stripFreeSuffix: false,
  defaultReasoningEffort: '',
  firstEventTimeoutMs: 30000,
  streamIdleTimeoutMs: 300000,
  streamRecovery: true,
  compactThinking: false,
  deferAutoTitle: true,
  toolResultMaxBytes: 24576,
  sessionAffinity: true,
  proxies: ['direct'],
  proxyfile: '',
  proxyStrategy: 'sticky',
  proxyMaxAttempts: 3,
  prefer: 'go',
  fallbackChain: '',
}

const ctxRef = { current: null }

async function bindDshLlmContracts() {
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    if (mod.LlmError) globalThis.__DSH_LLM_ERROR__ = mod.LlmError
    if (mod.attributionHeaders) globalThis.__DSH_ATTRIBUTION_HEADERS__ = mod.attributionHeaders
    if (mod.LlmAdapter) globalThis.__DSH_LLM_ADAPTER_BASE__ = mod.LlmAdapter
  } catch { /* 宿主预注入或 duck-typed 适配 */ }
}

export async function createRuntime(rawConfig = {}, { logger = console } = {}) {
  const cfg = normalizeConfig(rawConfig)
  const oauth = new OpenCodeOAuthStore({ server: cfg.server, path: authCachePath() })
  const usage = new UsageTracker({ path: usagePath() })
  await usage.load()

  const bridge = new FreeLaneBridge({ cfg, logger })
  const bridgeInfo = cfg.mode !== 'official'
    ? await bridge.start({ mode: 'auto' }).catch((err) => {
      logger.warn?.('[opencode-free] free-lane bridge unavailable:', err.message)
      bridge.transport = 'node'
      bridge.baseUrl = `${cfg.server}/inference/v1`
      return bridge.info()
    })
    : { transport: 'disabled', baseUrl: '', requiresOpenCodeCli: false }

  const proxyEntries = [
    ...cfg.proxies,
    ...(await loadProxyFile(cfg.proxyfile)),
    ...(cfg.proxyUrl ? [cfg.proxyUrl] : []),
  ]
  const exitPool = new ExitPool({
    entries: proxyEntries,
    strategy: cfg.proxyStrategy,
    maxAttempts: cfg.proxyMaxAttempts,
    cooldownBaseMs: cfg.proxyCooldownBaseMs,
    cooldownMaxMs: cfg.proxyCooldownMaxMs,
  })
  const credentialPool = new CredentialPool({ cfg, oauthStore: oauth })
  const probe = new ModelProbe({
    concurrency: cfg.probeConcurrency,
    intervalMinutes: cfg.probeIntervalMinutes,
    cachePath: probePath(),
  })
  await probe.load()

  const catalog = new ModelCatalog({
    server: cfg.server,
    gatewayUrl: bridgeInfo.transport === 'utls-bridge' || bridgeInfo.transport === 'external'
      ? bridge.baseUrl : '',
    catalogUrl: cfg.catalogUrl,
    modelsDevUrl: cfg.modelsDevUrl,
    cachePath: catalogCachePath(),
    ttlSeconds: cfg.catalogTtlSeconds,
    timeoutMs: cfg.catalogTimeoutMs,
    privacyFilter: cfg.privacyFilter,
    policy: {
      allowedModels: cfg.allowedModels,
      hiddenModels: cfg.hiddenModels,
      modelAliases: cfg.modelAliases,
      stripFreeSuffix: cfg.stripFreeSuffix,
    },
  })
  await catalog.loadFromCache()
  await catalog.refresh().catch((err) => logger.warn?.('[opencode-free] catalog refresh:', err.message))
  if (cfg.activeProbes && probe.shouldReprobe()) {
    await probe.probeAll(catalog.list()).catch(() => {})
  }

  const runtime = {
    cfg, oauth, usage, bridge, catalog, bridgeInfo, exitPool, credentialPool, probe,
    adapter: null,
    localGateway: null,
    router: new FallbackRouter({ cfg, catalog, usage }),
    probeTimer: null,
    catalogTimer: null,
  }

  const authFor = async (provider) => {
    if (provider === cfg.freeRoute && (cfg.mode === 'free-lane' || cfg.mode === 'dual') && !credentialPool.candidates(null, { anonymousAllowed: true }).length) {
      return { token: 'public', orgId: null }
    }
    const cred = await resolveCredential(ctxRef.current, cfg, { oauthStore: oauth })
    if (!cred) return null
    const account = oauth.data?.accounts?.[oauth.data?.active]
    return { token: cred.token, orgId: account?.orgId || null }
  }

  const endpointFor = () => `${cfg.server}/inference/v1/chat/completions`

  const AdapterClass = createAdapterClass(globalThis.__DSH_LLM_ADAPTER_BASE__)
  runtime.adapter = new AdapterClass({
    cfg, endpointFor, authFor, catalog, usage,
    exitPool, credentialPool, probe,
    freeBridge: cfg.mode !== 'official' ? bridge : null,
    onQuotaError: (info) => usage.markQuotaError(info),
  })
  runtime.localGateway = new LocalOpenAiGateway({
    cfg, bridge, catalog, adapter: runtime.adapter, logger,
  })
  return runtime
}

export function apply(ctx, config = {}) {
  ctxRef.current = ctx
  bindDshLlmContracts()

  let runtime
  const ready = (async () => {
    runtime = await createRuntime(config)
    // 关键：注册 provider 路由后，DSH 网页版 / Desktop / DSH Go 的模型列表都会出现
    // "opencode-free"（OpenCode 免费）与 "opencode-account"（OpenCode 账号）两栏。
    ctx.llm.registerAdapter([runtime.cfg.freeRoute, runtime.cfg.accountRoute], runtime.adapter)
    ctx.emit?.('opencode-free/models-updated', runtime.catalog.list())
    ctx.emit?.('opencode-free/ready', runtime.bridgeInfo)

    const notify = () => ctx.emit?.('opencode-free/models-updated', runtime.catalog.list())
    runtime.catalogTimer = setInterval(() => {
      runtime.catalog.refresh({ force: true }).then(notify).catch(() => {})
    }, Math.max(60, runtime.cfg.catalogTtlSeconds) * 1000)
    if (runtime.cfg.activeProbes) {
      runtime.probeTimer = setInterval(() => {
        runtime.probe.probeAll(runtime.catalog.list(), { onUpdate: notify }).catch(() => {})
      }, runtime.cfg.probeIntervalMinutes * 60_000)
    }
    return runtime
  })()

  ctx.on('agent/request', async (request, next) => {
    const rt = await ready
    if (rt.usage.isCoolingDown(request.provider, request.model)) {
      const alt = rt.router.nextCandidate({ provider: request.provider, model: request.model, code: 'QUOTA' })
      if (alt) { request.provider = alt.provider; request.model = alt.model }
    }
    // 自动标题延后：避免主回复生成时并发请求上游标题模型被拒。
    if (runtime?.cfg.deferAutoTitle && request.kind === 'title') {
      request.defer = true
    }
    if (typeof next === 'function') return await next(request)
  })

  const registerRoutes = (router) => {
    const handle = async (req, res) => {
      const rt = await ready
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname.replace(/^\/opencode-free\/?/, '')
      const json = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(obj))
      }
      try {
        if (path === 'state' && req.method === 'GET') {
          const cred = await resolveCredential(ctx, rt.cfg, { oauthStore: rt.oauth })
          const groups = rt.catalog.groupByAvailability(rt.probe)
          return json(200, {
            mode: rt.cfg.mode,
            bridge: rt.bridgeInfo,
            providers: [
              { id: rt.cfg.freeRoute, label: 'OpenCode 免费', models: rt.catalog.list().length },
              { id: rt.cfg.accountRoute, label: 'OpenCode 账号', models: rt.catalog.list().length },
            ],
            models: rt.catalog.list(),
            groups,
            probes: rt.probe.summary(),
            exitPool: rt.exitPool.snapshot(),
            credentialPool: rt.credentialPool.snapshot(),
            credential: credentialStatus(cred),
            accounts: rt.oauth.publicState(),
            usage: rt.usage.summary(7),
            delta: { configured: rt.usage.summary(1).totals.inputTokens, format: 'compact' },
          })
        }
        if (path === 'login/start' && req.method === 'POST') {
          return json(200, await rt.oauth.startDeviceLogin({ server: rt.cfg.server }))
        }
        if (path === 'login/poll' && req.method === 'POST') {
          return json(200, await rt.oauth.pollDeviceLogin())
        }
        if (path === 'login/logout' && req.method === 'POST') {
          await rt.oauth.revoke((await readBody(req)).accountId)
          return json(200, rt.oauth.publicState())
        }
        if (path === 'account/switch' && req.method === 'POST') {
          return json(200, await rt.oauth.switchAccount((await readBody(req)).accountId))
        }
        if (path === 'models/refresh' && req.method === 'POST') {
          const models = await rt.catalog.refresh({ force: true })
          ctx.emit?.('opencode-free/models-updated', models)
          return json(200, { models })
        }
        if (path === 'models/probe' && req.method === 'POST') {
          const summary = await rt.probe.probeAll(rt.catalog.list(), {
            onUpdate: () => ctx.emit?.('opencode-free/models-updated', rt.catalog.list()),
          })
          return json(200, summary)
        }
        if (path === 'usage' && req.method === 'GET') {
          return json(200, rt.usage.summary(Number(url.searchParams.get('days')) || 7))
        }
        if (path === 'selftest' && req.method === 'POST') {
          return json(200, await selfTest(rt))
        }
        if (path === 'gateway/start' && req.method === 'POST') {
          const token = await rt.localGateway.start()
          return json(200, {
            url: `http://${rt.cfg.gatewayHost}:${rt.cfg.gatewayPort + 1}/v1`,
            token,
            note: token ? '一次性明文 token，仅本次显示' : '使用环境变量中的 gateway token',
          })
        }
        return json(404, { error: 'not-found' })
      } catch (err) {
        return json(500, { error: err.message, code: err.code || 'PLUGIN_ERROR' })
      }
    }
    router.get?.('/opencode-free/*', handle)
    router.post?.('/opencode-free/*', handle)
    router.all?.('/opencode-free/*', handle)
  }

  for (const key of ['webServer', 'router', 'http']) {
    if (ctx[key]) {
      try { registerRoutes(ctx[key]); break } catch { /* 试下一个 */ }
    }
  }
  ctx.inject?.(['dshGo'], (sub) => import('./dshgo.js').then((m) => m.attach(sub, () => runtime)))

  ctx.on('dispose', () => {
    clearInterval(runtime?.catalogTimer)
    clearInterval(runtime?.probeTimer)
    runtime?.bridge?.stop()
    runtime?.localGateway?.stop()
  })
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

// 自检：不消耗模型额度，逐项报告网络、目录、凭据、出口池、线协议传输与隐私档位。
export async function selfTest(rt) {
  const checks = []
  const push = (name, ok, detail) => checks.push({ name, ok, detail })
  push('mode', true, rt.cfg.mode)
  push('openCodeCliRequired', true, false)
  push('bridge', rt.bridgeInfo.transport !== 'disabled', rt.bridgeInfo.transport)
  push('providerRoutes', true, `${rt.cfg.freeRoute}, ${rt.cfg.accountRoute}`)
  push('exitPool', rt.exitPool.entries.length > 0, `${rt.exitPool.entries.length} exits`)
  try {
    const res = await fetch(`${rt.cfg.server}/inference/v1/models`, {
      headers: { authorization: 'Bearer public' }, signal: AbortSignal.timeout(8000),
    })
    push('catalogEndpoint', res.ok, `HTTP ${res.status}`)
  } catch (err) {
    push('catalogEndpoint', false, err.message)
  }
  const cred = await resolveCredential(ctxRef.current, rt.cfg, { oauthStore: rt.oauth })
  push('credential', Boolean(cred) || rt.cfg.mode !== 'official', credentialStatus(cred).source)
  push('visibleFreeModels', rt.catalog.list().length > 0, `${rt.catalog.list().length} models`)
  push('privacyFilter', true, rt.cfg.privacyFilter)
  return {
    ok: checks.every((c) => c.ok),
    checks,
    freeLaneNote: '免费车道属于社区线协议兼容实现，可能随上游变更失效；请自行确认符合 OpenCode 服务条款。',
    complianceNote: '官方声明免费聊天模型仅限 OpenCode 客户端；账号 OAuth 的 Go / 付费模型为官方支持路径。',
  }
}
