import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, apply, callApi } from '../lib/index.js'
import { createAdapterClass } from '../lib/adapter.js'

const localCfg = {
  server: 'http://127.0.0.1:1',
  catalogUrl: 'http://127.0.0.1:1/models.json',
  modelsDevUrl: 'http://127.0.0.1:1/models-dev.json',
  catalogTimeoutMs: 500,
  catalogTtlSeconds: 60,
}

test('Config 实现同步 Standard Schema 并归一化默认值', () => {
  const schema = Config['~standard']
  assert.equal(schema.version, 1)
  const result = schema.validate({ mode: 'free-lane', proxies: 'direct,http://127.0.0.1:7890' })
  assert.equal(Boolean(result.then), false)
  assert.equal(result.issues, undefined)
  assert.equal(result.value.mode, 'free-lane')
  assert.deepEqual(result.value.proxies, ['direct', 'http://127.0.0.1:7890'])
  assert.equal(typeof result.value.catalogUrl, 'string')
  assert.ok(Config['~standard'].validate('bad').issues)
})

test('适配器满足 DSH LlmAdapter 元数据契约且不调用 ES 基类构造器', async () => {
  class MockLlmBase {
    constructor() { this.baseConstructed = true }
  }
  const rows = [
    { id: 'free-a', name: 'Free A', context: 128000, maxOutput: 8192 },
    { id: 'free-a', name: 'Duplicate A' },
    { id: 'free-b', name: 'Free B' },
  ]
  const catalog = {
    list: () => rows,
    refresh: async () => rows,
    find: (id) => rows.find((r) => r.id === id) || null,
  }
  const Cls = createAdapterClass(MockLlmBase)
  const adapter = new Cls({
    cfg: { route: 'opencode' },
    catalog,
  })
  assert.ok(adapter instanceof MockLlmBase)
  assert.equal(adapter.baseConstructed, true)

  const info = adapter.providerInfo('opencode')
  assert.equal(info.id, 'opencode')
  assert.equal(info.name, 'OpenCode')
  assert.ok(info.name.length > 0)

  const models = await adapter.listModels('opencode')
  assert.equal(models.length, 2)
  for (const m of models) {
    assert.equal(m.provider, 'opencode')
    assert.equal(typeof m.id, 'string')
    assert.ok(m.name.length > 0)
  }

  const resolved = await adapter.resolveModel('opencode', 'free-a')
  assert.equal(resolved.provider, 'opencode')
  assert.equal(resolved.id, 'free-a')
  assert.ok(resolved.name.length > 0)
  assert.equal(Number.isInteger(resolved.context.contextWindow) && resolved.context.contextWindow > 0, true)

  const prepared = await adapter.prepareCall('opencode', 'free-a')
  assert.equal(prepared.model.id, 'free-a')
  assert.equal(typeof prepared.stream, 'function')
})

test('apply 注册模型路由、webServer 前缀路由与 dshGo 面板回调，dispose 完整清理', async () => {
  const calls = { adapters: [], routes: [], panels: [], handlers: [], strips: [] }
  const disposers = []
  const dshGo = {
    strip: (id) => { calls.strips.push(id); return () => {} },
    panel: (id) => { calls.panels.push(id) },
    on: (id) => { calls.handlers.push(id) },
  }
  const ctx = {
    llm: { registerAdapter: (routes) => { calls.adapters.push(routes); return () => {} } },
    webServer: { register: (route) => { calls.routes.push(route); return () => {} } },
    get: (name) => (name === 'webServer' ? ctx.webServer : undefined),
    effect: (fn) => { disposers.push(fn()) },
    inject: (_deps, cb) => cb({ dshGo }),
    on: (_event, fn) => { disposers.push(fn) },
    emit: () => {},
  }
  await apply(ctx, { ...localCfg, activeProbes: false })
  for (const d of disposers.splice(0)) if (typeof d === 'function') d()

  assert.deepEqual(calls.adapters, [['opencode']])
  assert.equal(calls.routes.some((r) => r.kind === 'prefix' && r.path === '/opencode-free' && typeof r.handler === 'function'), true)
  for (const p of ['oc-models', 'oc-usage', 'oc-account']) assert.ok(calls.panels.includes(p), `panel ${p} registered`)
  for (const h of ['oc-login', 'oc-model-list', 'oc-copy-usage']) assert.ok(calls.handlers.includes(h), `handler ${h} registered`)
  assert.ok(calls.strips.includes('oc-quota'))
})

test('合并渠道 state 只返回一个 opencode provider，网页登录返回浏览器跳转 link', async () => {
  // 合并 provider 元数据验证
  const row = { id: 'm1', name: 'M1', context: 100000, maxOutput: 4096 }
  const { OpenCodeLlmAdapter } = await import('../lib/adapter.js')
  const ad = new OpenCodeLlmAdapter({ cfg: Config['~standard'].validate({}).value, catalog: { list: () => [row], refresh: async () => [row], find: () => row } })
  const prov = ad.providerInfo('opencode')
  assert.deepEqual(prov, { id: 'opencode', name: 'OpenCode' })

  // 匿名 AUTH 失败后自动回落到已登录 oauth 凭据
  const streamAd = new OpenCodeLlmAdapter({
    cfg: { ...Config['~standard'].validate({}).value, mode: 'dual' },
    catalog: { list: () => [row], find: () => row, refresh: async () => [row] },
  })
  streamAd.exitPool = { candidates: () => [{ id: 'direct', url: 'direct' }], report() {} }
  streamAd.credentialPool = {
    report() {},
    candidates: () => [
      { kind: 'anonymous', token: 'public', label: 'public' },
      { kind: 'oauth', token: null, label: 'oauth' },
    ],
  }
  streamAd.usage = { markQuotaError() {} }
  streamAd.probe = { record() {} }
  streamAd.authFor = async () => ({ token: 'oauth-token', orgId: null })
  const tried = []
  streamAd._attempt = async function* (_opts, { candidate }) {
    tried.push(candidate.credential.kind)
    if (candidate.credential.kind === 'anonymous') {
      const err = new Error('401 unauthorized')
      err.code = 'AUTH'
      err.status = 401
      throw err
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const chunks = []
  for await (const c of streamAd.stream({ provider: 'opencode', model: 'm1', messages: [] })) chunks.push(c)
  assert.deepEqual(tried, ['anonymous', 'oauth'])
  assert.equal(chunks.length, 1)
})

test('网页登录回调返回 link 浏览器跳转效果，不往输入框插文本', async () => {
  const { attach } = await import('../lib/dshgo.js')
  const handlers = {}
  const ctx = { dshGo: { strip() {}, panel() {}, on: (id, fn) => { handlers[id] = fn } } }
  const fakeApi = async (path) => {
    if (path === 'login/start') {
      return { userCode: 'ABCD-1234', verificationUri: 'https://opencode.ai/auth/device?user_code=ABCD-1234' }
    }
    return {}
  }
  attach(ctx, () => ({}), fakeApi)
  const res = handlers['oc-login']()
  assert.ok(res.pending)
  const out = await res.result()
  assert.equal(out.link, 'https://opencode.ai/auth/device?user_code=ABCD-1234')
  assert.equal(out.copy, 'ABCD-1234')
  assert.equal(out.insert, undefined)
})
