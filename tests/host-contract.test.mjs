import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, apply } from '../lib/index.js'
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
    cfg: { freeRoute: 'opencode-free', accountRoute: 'opencode-account' },
    catalog,
  })
  assert.ok(adapter instanceof MockLlmBase)
  assert.equal(adapter.baseConstructed, true)

  const info = adapter.providerInfo('opencode-free')
  assert.equal(info.id, 'opencode-free')
  assert.ok(info.name.length > 0)

  const models = await adapter.listModels('opencode-free')
  assert.equal(models.length, 2)
  for (const m of models) {
    assert.equal(m.provider, 'opencode-free')
    assert.equal(typeof m.id, 'string')
    assert.ok(m.name.length > 0)
  }

  const resolved = await adapter.resolveModel('opencode-free', 'free-a')
  assert.equal(resolved.provider, 'opencode-free')
  assert.equal(resolved.id, 'free-a')
  assert.ok(resolved.name.length > 0)
  assert.equal(Number.isInteger(resolved.context.contextWindow) && resolved.context.contextWindow > 0, true)

  const prepared = await adapter.prepareCall('opencode-free', 'free-a')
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

  assert.deepEqual(calls.adapters, [['opencode-free', 'opencode-account']])
  assert.equal(calls.routes.some((r) => r.kind === 'prefix' && r.path === '/opencode-free' && typeof r.handler === 'function'), true)
  for (const p of ['oc-models', 'oc-usage', 'oc-account']) assert.ok(calls.panels.includes(p), `panel ${p} registered`)
  for (const h of ['oc-login', 'oc-model-list', 'oc-copy-usage']) assert.ok(calls.handlers.includes(h), `handler ${h} registered`)
  assert.ok(calls.strips.includes('oc-quota'))
})
