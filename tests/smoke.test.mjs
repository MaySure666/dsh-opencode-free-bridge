import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenCodeOAuthStore } from '../src/auth.js'
import { ModelCatalog, isFreeModel, privacyAllowed, applyModelPolicy } from '../src/catalog.js'
import {
  sseToStreamChunks, shrinkToolOutput, sessionAffinityId, classifyError,
  compactCompletedThinking, needsStreamRecovery,
} from '../src/adapter.js'
import {
  applyFreeLaneProfile, encodeToolName, decodeToolName,
  mintSessionId, classifyFreeLaneError, detectWireProtocol, normalizeWireEvents,
} from '../src/wire-profile.js'
import { normalizeConfig } from '../src/config.js'
import { parseChain, FallbackRouter } from '../src/router.js'
import { ExitPool, CredentialPool, parseProxyEntry, loadProxyFile } from '../src/pool.js'
import { classifyProbeResult, ModelProbe } from '../src/probe.js'

const root = new URL('..', import.meta.url).pathname

test('GitHub 直装清单：dsh.bundle、dshGo 模型列表入口与预构建产物同步', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dshGo.v, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(pkg.dshGo)) <= 16 * 1024)
  assert.ok(!pkg.scripts?.prepare && !pkg.scripts?.postinstall, 'git 依赖不得触发构建脚本')
  assert.equal(pkg.main, './lib/index.js')
  const ids = []
  for (const entries of Object.values(pkg.dshGo.contributes)) for (const e of entries) ids.push(e.id)
  assert.equal(new Set(ids).size, ids.length, '贡献 id 必须跨插槽唯一')
  for (const id of ids) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/)
  assert.ok(ids.includes('oc-model-list'), 'DSH Go 需提供模型列表原生入口')
  assert.ok(pkg.dshGo.contributes.panels.some((p) => p.id === 'oc-models'))
  const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes(`name: ${pkg.name}`), 'cordis.patch.yml 的 name 必须是裸包名')
  const src = await readFile(join(root, 'src/index.js'), 'utf8')
  const lib = await readFile(join(root, 'lib/index.js'), 'utf8')
  assert.equal(src, lib, 'lib/ 预构建产物必须与 src/ 同步')
})

test('设备码 OAuth：申请、轮询慢退避、刷新与脱敏状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-auth-'))
  let tokenCalls = 0
  const fetchImpl = async (url, init) => {
    const reply = (obj, ok = true, status = 200) => ({
      ok, status, text: async () => JSON.stringify(obj), json: async () => obj,
    })
    if (url.endsWith('/auth/device/code')) {
      return reply({
        device_code: 'dev1', user_code: 'ABCD-1234',
        verification_uri_complete: 'https://opencode.ai/device?user_code=ABCD-1234',
        expires_in: 600, interval: 1,
      })
    }
    if (url.endsWith('/auth/device/token')) {
      tokenCalls++
      const params = new URLSearchParams(init.body)
      if (params.get('grant_type') === 'refresh_token') {
        return reply({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      if (tokenCalls === 1) return reply({ error: 'authorization_pending' }, false, 400)
      if (tokenCalls === 2) return reply({ error: 'slow_down' }, false, 400)
      return reply({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
    }
    if (url.endsWith('/api/user')) return reply({ id: 'u1', email: 'me@example.com' })
    if (url.endsWith('/api/orgs')) return reply([{ id: 'o1', name: 'Org' }])
    throw new Error(`unexpected url ${url}`)
  }
  const store = new OpenCodeOAuthStore({ server: 'https://opencode.ai', path: join(dir, 'auth.json'), fetchImpl })
  const started = await store.startDeviceLogin()
  assert.equal(started.userCode, 'ABCD-1234')
  const state = await store.pollDeviceLogin()
  assert.equal(state.accounts.length, 1)
  assert.equal(state.accounts[0].email, 'me@example.com')
  assert.equal('access' in state.accounts[0], false, '不得泄露 token')
  assert.equal(await store.getValidToken(), 'access-1')
  store.data.accounts[state.active].expiresAt = Date.now()
  assert.equal(await store.getValidToken(), 'access-2', '过期前主动刷新')
  await rm(dir, { recursive: true, force: true })
})

test('模型目录：多源合并、隐私分级、策略过滤与稳定排序', () => {
  const rows = [
    { id: 'deepseek-v4.1-flash-free', type: 'text' },
    { id: 'big-pickle', type: 'text' },
    { id: 'iceman-free', type: 'text', description: 'logs usage for feedback' },
    { id: 'jev-1.13-free', type: 'text' },
    { id: 'gpt-6.1-sol', type: 'text', cost: { input: 2 } },
    { id: 'mimo-v2.6-flash-free', type: 'text', deprecated: true },
  ]
  assert.equal(isFreeModel(rows[0]), true)
  assert.equal(isFreeModel(rows[1]), true)
  assert.equal(isFreeModel(rows[3]), false, 'System One 不作为 chat 模型')
  assert.equal(isFreeModel(rows[4]), false)
  assert.equal(isFreeModel(rows[5]), false, '已弃用模型不导入')
  assert.equal(privacyAllowed(rows[0], 'zero-retention'), true)
  assert.equal(privacyAllowed(rows[1], 'zero-retention'), false)
  assert.equal(privacyAllowed(rows[2], 'all'), true)

  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => url.includes('models.dev')
      ? { providers: { opencode: { models: { 'deepseek-v4.1-flash-free': { reasoning: true, limit: { context: 320000 }, modalities: { input: ['text', 'image'] } } } } } }
      : { data: rows },
  })
  const catalog = new ModelCatalog({ fetchImpl, privacyFilter: 'all' })
  return catalog.refresh({ force: true }).then((list) => {
    assert.equal(list.length, 3)
    const row = list.find((m) => m.id === 'deepseek-v4.1-flash-free')
    assert.equal(row.context, 320000)
    assert.equal(row.vision, true)
    assert.equal(row.reasoning, true)
    const policy = applyModelPolicy(list, { hiddenModels: ['big-pickle'], modelAliases: { 'iceman-free': 'Zeta Free' } })
    assert.equal(policy.length, 2)
    assert.equal(policy.at(-1).displayName, 'Zeta Free')
  })
})

test('StreamChunk 协议：reasoning/text 分离、usage 在 finish 之前、块成对', () => {
  const events = [
    { choices: [{ delta: { reasoning_content: 'thinking' } }] },
    { choices: [{ delta: { content: 'Hi' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"cmd":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] },
    { choices: [{ finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]
  const chunks = [...sseToStreamChunks(events)]
  assert.equal(chunks.at(-1).type, 'finish')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' })
  assert.equal(chunks.at(-2).type, 'usage')
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 10, outputTokens: 5 })
  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'thinking'))
  assert.equal(chunks.filter((c) => c.type === 'block-start').length, chunks.filter((c) => c.type === 'block-end').length)
  assert.equal(needsStreamRecovery([...sseToStreamChunks([
    { choices: [{ delta: { reasoning_content: 'cut' } }] },
    { choices: [{ finish_reason: 'length' }] },
  ])]), true)
})

test('线协议门禁：canonical session、核心工具四件套、NBSP 与错误细分', () => {
  const encoded = encodeToolName('my_tool')
  assert.equal(decodeToolName(encoded), 'my_tool')
  assert.equal(encoded.startsWith('custom_'), true)
  const { body, headers } = applyFreeLaneProfile({
    model: 'big-pickle',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'function', function: { name: 'my_tool', description: 'read file', parameters: { type: 'object', properties: {} } } }],
  }, { sessionId: mintSessionId(Date.now(), 3) })
  assert.equal(body.stream, true)
  assert.match(body.messages[0].content, /<env>[\s\S]*<\/env>/)
  const names = body.tools.map((t) => t.function.name)
  for (const core of ['read', 'bash', 'glob', 'grep']) assert.ok(names.includes(core))
  assert.ok(names.includes(encoded))
  for (const t of body.tools) {
    assert.ok(Object.keys(t.function.parameters.properties || {}).length > 0)
    assert.ok(!/[^\u00a0] [^\u00a0]/.test(t.function.description), '描述中普通空格应替换为 NBSP')
  }
  assert.equal(headers.Authorization, 'Bearer public')
  assert.match(headers['x-opencode-session'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(classifyFreeLaneError(403, 'FreeTierError').code, 'FINGERPRINT_REJECTED')
  assert.equal(classifyFreeLaneError(429, 'FreeUsageLimitError').code, 'QUOTA')
  assert.equal(classifyFreeLaneError(426, 'UpgradeRequired').code, 'UPGRADE_REQUIRED')
  assert.equal(classifyFreeLaneError(410, 'ModelDeprecated').code, 'MODEL_DEPRECATED')
  assert.equal(classifyError(401, 'Missing API key'), 'AUTH')
})

test('三协议解码：responses / messages 归一化到 chat delta', () => {
  assert.equal(detectWireProtocol('event: response.output_text.delta\n'), 'responses')
  assert.equal(detectWireProtocol('event: content_block_delta\n'), 'messages')
  assert.equal(detectWireProtocol('data: {"choices":[]}\n\n'), 'chat')
  const responses = [...normalizeWireEvents('responses', [
    { type: 'response.output_text.delta', delta: 'Hello' },
    { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 3 } } },
  ])]
  assert.equal(responses[0].choices[0].delta.content, 'Hello')
  assert.equal(responses.at(-1).usage.prompt_tokens, 7)
  const messages = [...normalizeWireEvents('messages', [
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
  ])]
  assert.equal(messages[0].choices[0].delta.reasoning_content, 'hmm')
})

test('出口池与凭据池：#pool 解析、冷却、亲和、脱敏与匿名熔断', async () => {
  assert.equal(parseProxyEntry('http://u:p@127.0.0.1:7890#pool').pool, true)
  assert.equal(parseProxyEntry('pool+socks5://127.0.0.1:1080').pool, true)
  assert.equal(parseProxyEntry('direct4').stack, 'direct4')
  const dir = await mkdtemp(join(tmpdir(), 'oc-proxy-'))
  await writeFile(join(dir, 'proxies.txt'), '# comment\nsocks5://127.0.0.1:1080\n\n')
  const fileEntries = await loadProxyFile(join(dir, 'proxies.txt'))
  assert.equal(fileEntries.length, 1)
  const pool = new ExitPool({
    entries: ['direct', 'socks5://u:secret@127.0.0.1:1080', 'http://127.0.0.1:7890#pool'],
    cooldownBaseMs: 1000, cooldownMaxMs: 2000,
  })
  const first = pool.select('sess-1')
  assert.equal(pool.select('sess-1').id, first.id, '同会话粘性')
  pool.report(first, { ok: false, status: 429, retryAfter: '1' })
  assert.ok(pool.snapshot().entries.some((e) => e.cooling))
  assert.ok(!JSON.stringify(pool.snapshot()).includes('secret'), '代理密码必须脱敏')
  const cfg = normalizeConfig({ anonymousBackoff: { threshold: 2, baseHours: 1, maxHours: 24 } })
  const creds = new CredentialPool({ cfg })
  const anon = creds.candidates(null, { anonymousAllowed: true })[0]
  creds.report(anon, { ok: false, status: 429 })
  creds.report(anon, { ok: false, status: 429 })
  assert.equal(creds.snapshot().activeAnonymousCooling, true)
  await rm(dir, { recursive: true, force: true })
})

test('可用性探测：分类规则与 5xx 不降级', () => {
  assert.equal(classifyProbeResult(200, ''), 'available')
  assert.equal(classifyProbeResult(410, 'ModelDeprecated'), 'unavailable')
  assert.equal(classifyProbeResult(403, 'RegionError'), 'region-blocked')
  assert.equal(classifyProbeResult(429, 'FreeUsageLimitError', '60').state, 'throttled')
  assert.equal(classifyProbeResult(500, 'oops'), 'unknown')
  assert.equal(classifyProbeResult(403, 'FreeTierError'), 'unknown')
  const probe = new ModelProbe({ now: () => 100000 })
  probe.record('m1', 200, '')
  assert.equal(probe.stateOf('m1'), 'available')
  probe.record('m1', 429, 'FreeUsageLimitError', '30')
  assert.equal(probe.stateOf('m1'), 'throttled')
})

test('工具瘦身、思考精简、会话亲和、降级链与配置归一化', () => {
  const long = 'A'.repeat(100_000)
  const trimmed = shrinkToolOutput(long, 4096)
  assert.ok(Buffer.byteLength(trimmed) < 5000)
  assert.match(trimmed, /trimmed/)
  const compacted = compactCompletedThinking([
    { role: 'assistant', reasoning: 'old thought', content: 'done' },
    { role: 'user', content: 'next' },
    { role: 'assistant', reasoning: 'current thought', content: 'working' },
  ])
  assert.equal(compacted[0].reasoning, undefined)
  assert.equal(compacted[2].reasoning, 'current thought')
  assert.equal(sessionAffinityId('s1'), sessionAffinityId('s1'))
  assert.notEqual(sessionAffinityId('s1'), sessionAffinityId('s2'))
  const cfg = normalizeConfig({ mode: 'unknown', privacyFilter: 'unknown' })
  assert.equal(cfg.mode, 'dual')
  assert.equal(cfg.privacyFilter, 'zero-retention')
  const chain = parseChain('opencode-free/deepseek-v4.1-flash-free,opencode-account/deepseek-v4.1-flash')
  assert.equal(chain.length, 2)
  const router = new FallbackRouter({ cfg, catalog: { list: () => [] }, usage: { isCoolingDown: () => false } })
  assert.deepEqual(
    router.nextCandidate({ provider: 'opencode-free', model: 'deepseek-v4.1-flash-free', code: 'QUOTA' }),
    { provider: 'opencode-account', model: 'deepseek-v4.1-flash' },
  )
})
