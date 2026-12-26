// DSH Web / Desktop Client 半侧：设置页「OpenCode 免费模型」与侧边栏额度胶囊。
// 所有数据来自 Host 端点 /opencode-free/*，不直接接触凭据值。

export const name = 'opencode-free-bridge-client'

const ENDPOINT = '/opencode-free'

async function api(path, method = 'GET', body) {
  const res = await fetch(`${ENDPOINT}/${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

const ACTION_PATHS = {
  'start-device-login': 'login/start',
  'finish-device-login': 'login/poll',
  logout: 'login/logout',
  'refresh-models': 'models/refresh',
  'probe-models': 'models/probe',
  selftest: 'selftest',
  'gateway-start': 'gateway/start',
}

export function describeState(state) {
  if (!state) return '未初始化'
  const mode = state.mode === 'dual' ? '双通道自动降级'
    : state.mode === 'free-lane' ? '匿名免费车道' : 'OpenCode 账号（官方）'
  return `${mode} · ${state.bridge?.transport || 'disabled'} · 无需 OpenCode 客户端`
}

export function settingsPageModel(state) {
  const probes = state?.probes?.byState || {}
  const exits = state?.exitPool?.entries || []
  return {
    title: 'OpenCode 免费模型',
    sections: [
      {
        id: 'status',
        title: '连接状态',
        rows: [
          { label: '当前模式', value: state?.mode === 'official' ? 'OpenCode 账号（官方）' : describeState(state) },
          { label: '传输方式', value: state?.bridge?.transport || 'disabled' },
          { label: 'provider 路由', value: (state?.providers || []).map((p) => `${p.id} (${p.label})`).join('、') || 'opencode-free、opencode-account' },
          { label: '需要安装 OpenCode CLI', value: '否' },
          { label: '凭据', value: describeState(state) },
        ],
      },
      {
        id: 'login',
        title: 'OpenCode 账号登录',
        actions: [
          { id: 'start-device-login', label: '设备码登录' },
          { id: 'finish-device-login', label: '完成登录' },
          { id: 'logout', label: '退出登录' },
        ],
        note: '通过 opencode.ai 官方设备码 OAuth 授权，token 仅存本机 DSH 凭据目录。',
      },
      {
        id: 'models',
        title: '可用免费模型',
        count: state?.models?.length || 0,
        rows: [
          { label: '可用 / 限流 / 区域受限', value: `${probes.available || 0} / ${probes.throttled || 0} / ${probes['region-blocked'] || 0}` },
          { label: '模型列表', value: (state?.models || []).slice(0, 6).map((m) => m.displayName || m.name).join('、') || '—' },
        ],
        note: '按隐私档位过滤；上游免费池会轮换，模型列表变化会通知选择器重新读取。主动探测会消耗少量额度。',
        actions: [{ id: 'refresh-models', label: '刷新模型' }, { id: 'probe-models', label: '探测可用性' }],
      },
      {
        id: 'exits',
        title: '出口池与降级',
        rows: [
          { label: '出口数量', value: `${exits.filter((e) => !e.cooling).length}/${exits.length} 可用` },
          { label: '匿名通道熔断', value: state?.credentialPool?.activeAnonymousCooling ? '已熔断' : '正常' },
          { label: '降级链', value: '匿名 public → 账号 OAuth → 出口轮换 → fallbackChain' },
        ],
      },
      {
        id: 'usage',
        title: '用量与冷却',
        rows: [
          { label: '近 7 天请求', value: state?.usage?.totals?.requests || 0 },
          { label: '输入 token', value: state?.usage?.compact?.inputTokens || '0' },
          { label: '输出 token', value: state?.usage?.compact?.outputTokens || '0' },
          { label: '冷却中模型', value: Object.keys(state?.usage?.cooldowns || {}).length },
        ],
      },
      {
        id: 'diagnostics',
        title: '自检与本地网关',
        actions: [{ id: 'selftest', label: '运行自检（不消耗额度）' }, { id: 'gateway-start', label: '启动本地 OpenAI 兼容网关' }],
      },
    ],
  }
}

export function apply(ctx) {
  const slots = ctx.slots || ctx.client?.slots
  if (!slots) return
  const React = ctx.react || globalThis.React
  if (!React) return

  const stateStore = { current: null }
  const refresh = async () => {
    stateStore.current = await api('state')
    return stateStore.current
  }

  const SettingsSection = () => {
    const [state, setState] = React.useState(stateStore.current)
    const [notice, setNotice] = React.useState('')
    React.useEffect(() => { refresh().then(setState).catch((e) => setNotice(e.message)) }, [])
    const run = async (id) => {
      const path = ACTION_PATHS[id]
      if (!path) return
      try {
        const result = await api(path, 'POST')
        if (path === 'login/start') {
          setNotice(`请在浏览器打开 ${result.verificationUri}，输入验证码 ${result.userCode}；随后点「完成登录」。`)
        } else if (path === 'login/poll') {
          setNotice('登录成功')
        } else if (path === 'gateway/start') {
          setNotice(`网关已启动：${result.url}（token 仅本次显示：${result.token || '见环境变量'}）`)
        } else if (path === 'selftest') {
          setNotice(result.ok ? '自检通过' : `自检发现 ${result.checks.filter((c) => !c.ok).length} 项失败`)
        } else {
          setNotice('已完成')
        }
        if (path !== 'login/start') await refresh().then(setState)
      } catch (e) { setNotice(e.message) }
    }
    const model = settingsPageModel(state)
    return React.createElement('div', { className: 'oc-free-settings' },
      React.createElement('h3', null, model.title),
      React.createElement('p', null, notice),
      model.sections.map((sec) => React.createElement('section', { key: sec.id },
        React.createElement('h4', null, sec.title),
        (sec.rows || []).map((r) => React.createElement('div', { key: r.label }, `${r.label}: ${r.value}`)),
        sec.note && React.createElement('p', null, sec.note),
        (sec.actions || []).map((a) => React.createElement('button', {
          key: a.id,
          onClick: () => run(a.id),
        }, a.label)),
      )),
    )
  }

  const QuotaCapsule = () => {
    const [text, setText] = React.useState('OpenCode')
    React.useEffect(() => {
      refresh().then((s) => setText(s.usage?.compact?.inputTokens ? `${s.usage.compact.inputTokens} tok` : 'OpenCode'))
        .catch(() => setText('OpenCode'))
    }, [])
    return React.createElement('span', null, text)
  }

  slots.register?.('settings.section', {
    id: 'opencode-free',
    title: 'OpenCode 免费模型',
    component: SettingsSection,
  })
  slots.register?.('sidebar.footer.action', {
    id: 'opencode-free-quota',
    component: QuotaCapsule,
    onClick: () => slots.open?.('settings.section', 'opencode-free'),
  })
}
