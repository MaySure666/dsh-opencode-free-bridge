// DSH Go 原生插件协议 v1 宿主半边。
// 清单见 package.json 的 dshGo 块；只在装了 dsh-go-bridge 的主机上激活。
// 网页模式（DSH Go 内嵌主机 Web UI）自动复用 client.js 的设置页。
// 注意：DSH Go 模型列表本身来自宿主 ctx.llm 注册的 provider 路由，
// 本文件额外提供「模型列表」原生面板，方便直接查看/探测/切换。

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const viewPath = (file) => readFile(join(here, '..', 'views', file), 'utf8').then(JSON.parse)

const ENDPOINT = '/opencode-free'

async function api(path, method = 'GET', body) {
  const res = await fetch(`${ENDPOINT}/${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function modelSummary(state) {
  const models = state?.models || []
  return models.slice(0, 8).map((m) => `${m.displayName || m.name}${m.vision ? ' [img]' : ''}${m.reasoning ? ' [think]' : ''}`).join(' · ')
    + (models.length > 8 ? ` …(+${models.length - 8})` : '')
}

export async function attach(ctx, getRuntime) {
  const [usageView, accountView, modelsView] = await Promise.all([
    viewPath('usage.json'),
    viewPath('account.json'),
    viewPath('models.json'),
  ])

  // composer.strip：输入框上方显示今日用量与冷却状态
  ctx.dshGo.strip('oc-quota', (scope, emit, caps) => {
    let alive = true
    const tick = async () => {
      try {
        const s = await api('state')
        if (!alive) return
        const tok = s.usage?.compact?.inputTokens || '0'
        const cooling = Object.keys(s.usage?.cooldowns || {}).length
        const zh = caps.locale?.startsWith('zh')
        emit({
          text: cooling
            ? `${zh ? '今日' : 'Today'} ${tok} tok · ${cooling} ${zh ? '冷却' : 'cool'}`
            : `${zh ? '今日' : 'Today'} ${tok} tok`,
          icon: 'chart',
          tone: cooling ? 'warn' : 'muted',
        })
      } catch { emit({ text: caps.locale?.startsWith('zh') ? 'OpenCode 离线' : 'OpenCode offline', tone: 'muted' }) }
    }
    tick()
    const timer = setInterval(tick, 30_000)
    return () => { alive = false; clearInterval(timer) }
  })

  // 面板 1：模型列表（DSH Go 原生入口，对应模型选择器中的「OpenCode 免费」分组）
  ctx.dshGo.panel('oc-models', {
    view: modelsView,
    data: (scope, emit, caps) => {
      let alive = true
      const tick = async () => {
        try {
          const s = await api('state')
          if (!alive) return
          const p = s.probes?.byState || {}
          const zh = caps.locale?.startsWith('zh')
          emit({
            providers: (s.providers || []).map((x) => x.label).join(' / '),
            count: String(s.models?.length || 0),
            probeSummary: `${p.available || 0} / ${p.throttled || 0} / ${p['region-blocked'] || 0}`,
            exits: `${(s.exitPool?.entries || []).filter((e) => !e.cooling).length}/${(s.exitPool?.entries || []).length}`,
            modelList: modelSummary(s) || (zh ? '暂无模型，请点刷新' : 'No models, tap refresh'),
          })
        } catch { /* 保留上次数据 */ }
      }
      tick()
      const timer = setInterval(tick, 30_000)
      return () => { alive = false; clearInterval(timer) }
    },
    actions: {
      refresh: async () => {
        await api('models/refresh', 'POST')
        return { toast: '已刷新模型目录', refresh: true }
      },
      probe: async () => {
        const r = await api('models/probe', 'POST')
        return { toast: `探测完成：可用 ${r.byState?.available || 0}`, refresh: true }
      },
      swap: () => swapModel(getRuntime),
    },
  })

  // 面板 2：免费额度与用量
  ctx.dshGo.panel('oc-usage', {
    view: usageView,
    data: (scope, emit, caps) => {
      let alive = true
      const tick = async () => {
        try {
          const s = await api('state')
          if (!alive) return
          emit({
            mode: s.mode,
            bridge: s.bridge?.transport || '-',
            requests: String(s.usage?.totals?.requests || 0),
            inputTokens: s.usage?.compact?.inputTokens || '0',
            outputTokens: s.usage?.compact?.outputTokens || '0',
            exits: `${(s.exitPool?.entries || []).filter((e) => !e.cooling).length}/${(s.exitPool?.entries || []).length}`,
            cooldowns: Object.keys(s.usage?.cooldowns || {}).join(', ') || (caps.locale?.startsWith('zh') ? '无' : 'none'),
          })
        } catch { /* 保留上次数据 */ }
      }
      tick()
      const timer = setInterval(tick, 30_000)
      return () => { alive = false; clearInterval(timer) }
    },
    actions: {
      refresh: async () => { await api('models/refresh', 'POST'); return { toast: '已刷新', refresh: true } },
      selftest: async () => {
        const r = await api('selftest', 'POST')
        return { toast: r.ok ? '自检通过' : '自检有失败项，请查看详情', refresh: true }
      },
    },
  })

  // 面板 3：OpenCode 账号状态与设备码登录
  ctx.dshGo.panel('oc-account', {
    view: accountView,
    data: (scope, emit, caps) => {
      let alive = true
      const tick = async () => {
        try {
          const s = await api('state')
          if (!alive) return
          emit({
            account: s.credential?.configured ? (s.credential.email || s.credential.source) : (caps.locale?.startsWith('zh') ? '未登录' : 'Signed out'),
            active: s.accounts?.active || '-',
            count: String(s.accounts?.accounts?.length || 0),
            code: s.accounts?.pending?.userCode || '-',
            url: s.accounts?.pending?.verificationUri || '',
          })
        } catch { /* ignore */ }
      }
      tick()
      const timer = setInterval(tick, 15_000)
      return () => { alive = false; clearInterval(timer) }
    },
    actions: {
      login: async () => {
        const d = await api('login/start', 'POST')
        return { toast: `验证码 ${d.userCode}`, patch: { code: d.userCode, url: d.verificationUri } }
      },
      poll: async () => { await api('login/poll', 'POST'); return { toast: '登录成功', refresh: true } },
      logout: async () => { await api('login/logout', 'POST'); return { toast: '已退出', refresh: true } },
    },
  })

  ctx.dshGo.on('oc-login', () => ({
    pending: { label: '等待 OpenCode 授权', timeoutMs: 60_000 },
    result: async () => {
      const start = await api('login/start', 'POST')
      return {
        copy: start.verificationUri,
        toast: `验证码 ${start.userCode}`,
        insert: `OpenCode 授权：${start.verificationUri}（验证码 ${start.userCode}）`,
      }
    },
  }))

  ctx.dshGo.on('oc-model-list', () => swapModel(getRuntime))
  ctx.dshGo.on('oc-swap', () => swapModel(getRuntime))

  ctx.dshGo.on('oc-copy-usage', async () => {
    const s = await api('state')
    const summary = `OpenCode 免费模型 · ${s.mode} · 请求 ${s.usage?.totals?.requests || 0} · 输入 ${s.usage?.compact?.inputTokens || 0} · 输出 ${s.usage?.compact?.outputTokens || 0} · 模型 ${s.models?.length || 0}`
    return { copy: summary, toast: '已复制用量摘要' }
  })
}

function swapModel(getRuntime) {
  const rt = getRuntime()
  if (!rt) return { toast: '插件尚未就绪' }
  const models = rt.catalog.list()
  if (!models.length) return { toast: '暂无可用免费模型' }
  const next = models[(rt._swapIndex = ((rt._swapIndex || 0) + 1) % models.length)]
  return { insert: `请使用模型 ${next.id} 继续。`, toast: `已切换到 ${next.displayName || next.name}` }
}
