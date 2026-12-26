# dsh-opencode-free-bridge

在 **DeepSeek Harness（DSH 网页版 / Desktop / DSH Go 原生版）** 的模型列表里直接使用 OpenCode 免费模型 —— **不安装 OpenCode 客户端**，支持 OpenCode 账号设备码登录、匿名 public 双通道自动降级、出口池轮换、实时模型目录与可用性探测。

> 非官方项目，与 OpenCode / DeepSeek 无隶属关系。OpenCode 官方声明「Free-tier chat models require OpenCode」，免费车道属于社区线协议兼容实现，可能随上游门禁变更失效；请自行确认符合 OpenCode 服务条款。账号 OAuth 的 Go / 付费模型为官方支持路径。

## 一、在 DSH Go 的模型列表里找到这一栏

安装并重启后，有**两个可见入口**：

1. **模型选择器**（对话输入框上方的模型选择）：
   - **OpenCode**（统一 provider id：`opencode`，`route` 可配置）—— 免费渠道与账户渠道合并后的单一分组：免费模型优先走匿名/免费线协议，额度受限或未授权时自动回落到已登录账户（OAuth）凭据。
2. **原生面板与胶囊**：输入框上方「网页登录」胶囊可直接拉起设备码并**自动跳转浏览器打开 OpenCode 授权网页**（验证码同时复制到剪贴板）；面板里另有「打开 OpenCode 官网」直达按钮，以及模型刷新、可用性探测和登录状态查询。

原理：DSH Go 的模型列表读取宿主 `ctx.llm.registerAdapter` 注册的 provider 路由；本包在 `cordis.patch.yml` 中声明 `dsh.bundle.patch`，宿主启动时自动加载 `lib/index.js` 并只注册一条合并路由 `opencode`，因此 **DSH Go 原生版、DSH Go 网页模式、DSH 网页版/Desktop 共用同一个 OpenCode provider 分组**，不再拆成免费/账号两栏。

## 二、GitHub 直装（无需构建授权）

仓库已提交预构建产物 `lib/`，且**没有 `prepare` / `postinstall` 脚本**，pnpm 不会拦截 git 依赖构建。

```sh
# DSH 网页版 / headless profile
dsh plugin --profile web add github:<owner>/dsh-opencode-free-bridge

# DSH Desktop
dsh plugin --profile desktop add github:<owner>/dsh-opencode-free-bridge

# 固定 commit（生产推荐）
dsh plugin --profile web add github:<owner>/dsh-opencode-free-bridge#<commit-sha>

# 无全局 dsh 命令时
npx -y @deepseek-ai/dsh plugin --profile web add github:<owner>/dsh-opencode-free-bridge
```

若 profile 目录含 `pnpm-workspace.yaml` 报 `ERR_PNPM_ADDING_TO_ROOT`，追加 `-w` 参数。安装后**重启一次 DSH**，然后在模型选择器中选 **OpenCode 免费**。

DSH Go 手机端：`设置 → 插件 → 插件市场` 搜索 **OpenCode 免费模型**，或先在电脑上装好插件后通过 DSH Remote 连接同一主机（原生 UI 需要主机上的 `dsh-go-bridge`）。

验证：

```sh
dsh --profile web --dump-config | grep -A 2 opencode-free-bridge
```

## 三、上传到 GitHub

```sh
bash scripts/upload-to-github.sh <your-name>/dsh-opencode-free-bridge
bash scripts/upload-to-github.sh <your-name>/dsh-opencode-free-bridge --private --tag v1.0.0
```

脚本会依次：构建 `lib/` → 运行离线自检 → `git init` / `gh repo create` → 提交推送 → 可选打 tag 触发 `.github/workflows/release.yml`（校验 `lib/` 与 `src/` 一致、跑测试、`npm pack` 并上传 `.tgz` 到 Release）。前置条件：`gh auth login`、Node.js ≥ 22。

## 四、功能总览

| 分组 | 能力 | 来源参考 |
|---|---|---|
| 双通道自动降级 | `dual` 模式：匿名 `Bearer public` → 账号设备码 OAuth → 出口轮换 → `fallbackChain`；匿名连续失败自动熔断（1h~24h） | opencode2api、Coding2API |
| 门禁对齐 | `/inference/v1/chat/completions`、canonical 降序 `ses_` 会话 ID、`<env>` 系统块、`read/bash/glob/grep` 四件套且 `properties` 非空、NBSP 中性描述、工具名可逆编码、强制流式、`426` 版本升级提示 | dsh-opencode-bridge、artorias-zj/dsh-opencode-free-model、shiyanYX/opencode2api |
| 稳定传输 | 首事件超时（30s）+ 空闲看门狗（300s）、三协议（Chat Completions / Responses / Messages）按响应体形状解码并回放嗅探字节、推理截断续写、reasoning 与 text 块分离 | opencode2dsh、artorias-zj/dsh-opencode-free-model |
| 出口池 | `direct/direct4/direct6/http/https/socks5/socks5h`，支持 `#pool` / `pool+` 轮换池与 `proxyfile`；静态出口指数冷却 + `Retry-After`、`sticky` 会话亲和与故障迁移、脱敏快照 | jasonxu114514/opencode2api、oc2api |
| 多凭据池 | `zenKeys` / `goKeys` 分池 + `prefer: go|zen` + OAuth 账号，凭据级冷却与会话亲和 | jasonxu114514/opencode2api |
| 模型目录 | 实时目录 ∩ `models.opencode.ai/api.json` / `models.dev/api.json` 元数据 → 磁盘缓存 → 随包快照三级回退；定时刷新并通知模型选择器；隐私档位、白名单/隐藏/别名/去 `-free` 后缀、按显示名自然排序 | dsh-opencode-zen、dsh-opencode-go-model-list |
| 可用性探测 | 默认被动记录真实请求；可选主动探测（并发 2，分类 available / region-blocked / unavailable / throttled / unknown，5xx 不降级，全 429 指数退避） | artorias-zj/dsh-opencode-free-model、opencode2api |
| 能力声明 | reasoning effort 分级、按元数据声明图片输入（纯文本模型自动替换为占位符）、上下文/输出上限 | opencode2dsh |
| 体验与运维 | 上下文思考精简（仅清除已完成轮次）、自动标题延后、工具输出瘦身（头尾保留）、脱敏用量看板、零额度自检、本地 OpenAI 兼容网关（流式 + 非流式聚合 + reasoning + 工具调用） | dsh-opencode-bridge、Coding2API |
| 账号登录 | 官方设备码 OAuth：申请 → 展示 `user_code` 与授权链接 → 轮询（处理 `authorization_pending` / `slow_down`）→ 刷新与撤销；token 只存 `~/.dsh/cache/opencode-free-auth.json`（0600） | opencode2api Go OAuth |

## 五、配置参考

默认配置开箱即用，覆盖时编辑 profile 的 `cordis.patch.yml`：

```yaml
- insert:
    - id: opencode-free-bridge
      name: dsh-opencode-free-bridge
      config:
        mode: dual                 # dual | official | free-lane
        privacyFilter: zero-retention  # zero-retention | balanced | all
        catalogTtlSeconds: 300
        activeProbes: false        # 主动探测会消耗少量免费额度
        proxies:
          - direct
          - socks5://127.0.0.1:1080
          - http://127.0.0.1:7890#pool
        proxyStrategy: sticky      # sticky | round_robin
        proxyMaxAttempts: 3
        prefer: go                 # go | zen
        route: opencode             # 免费与账户合并后的单一 provider id
        fallbackChain: 'opencode/deepseek-v4.1-flash-free,opencode/deepseek-v4.1-flash'
        streamRecovery: true
        compactThinking: false
        deferAutoTitle: true
        allowedModels: []
        hiddenModels: []
        modelAliases: {}
        stripFreeSuffix: false
        defaultReasoningEffort: ''
```

环境变量：`OPENCODE_API_KEY`、`OPENCODE_ACCESS_TOKEN`、`OPENCODE_ZEN_KEYS`（逗号分隔）、`OPENCODE_GO_KEYS`、`OPENCODE_FREE_GATEWAY_TOKEN`、`OPENCODE2API_BIN`、`OPENCODE_FREE_GATEWAY_TOKEN`。

可选 **uTLS 单二进制桥**：纯 Node 无法复刻 Bun 的 TLS ClientHello。如果 403 `FreeTierError` 持续出现，可放一个 `opencode2api` 单二进制到 PATH（无需 OpenCode CLI），或在 `freeGatewayUrl` 指向自建网关（如 `http://127.0.0.1:8000`），插件会自动走 `utls-bridge` / `external` 传输。这是「不安装 OpenCode 客户端」前提下最轻的补强方式。

## 六、排障

| 现象 | 原因与处理 |
|---|---|
| DSH Go 模型列表看不到这一栏 | 确认已重启引擎；`设置 → 插件` 中插件已启用；DSH Remote 下需主机安装而非手机本机；检查 `dsh --profile web --dump-config` 是否只有一条 `opencode-free-bridge` |
| `403 FreeTierError` | 线协议整形与上游当前版本不匹配；配 `opencode2api` 单二进制桥或 `freeGatewayUrl`，或切 `mode: official` 用账号 OAuth |
| `426 UpgradeRequired` | UA 版本低于上游门槛，更新 `userAgent` 配置 |
| `429 FreeUsageLimitError` | 免费额度按出口 IP / 会话桶限额；配置代理出口池或等待 `Retry-After`；可切账号通道 |
| `410 ModelDeprecated` | 免费池轮换，点「刷新模型目录」重新拉取 |
| `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` | 本包无 prepare 脚本；若仍出现，确认安装的是本仓库默认分支且 `lib/` 已提交 |

## 七、项目结构

```
package.json                # dsh.bundle + dshGo v1 清单，无构建脚本
cordis.patch.yml            # Cordis 配置层，注册 provider 路由
lib/                        # 预构建产物（由 scripts/build.mjs 从 src 同步，提交到仓库）
src/
  index.js                  # Host 入口、provider 注册、HTTP 端点、定时任务
  config.js auth.js         # 配置归一化、设备码 OAuth
  catalog.js probe.js       # 多源模型目录、可用性探测
  pool.js                   # 出口池、凭据池、匿名熔断
  wire-profile.js           # 线协议整形、canonical session、三协议解码
  adapter.js                # DSH LlmAdapter、看门狗、续写、降级重试
  gateway.js                # 轻量桥接、本地 OpenAI 兼容网关
  router.js usage.js        # 降级链、脱敏用量与冷却
  client.js dshgo.js        # Web Client 与 DSH Go 原生 UI
views/                      # DSH Go 原生面板视图（模型列表 / 用量 / 账号）
data/models.snapshot.json   # 离线目录兜底快照
tests/smoke.test.mjs        # 9 组离线自检
scripts/upload-to-github.sh # 一键构建、自检、上传 GitHub
.github/workflows/release.yml
```

## 八、安全与隐私

- 凭据仅存本机 `~/.dsh/cache/` 下的 0600 文件，配置里只保存引用名；HTTP 状态接口与原生面板只输出脱敏快照，绝不返回 token 或代理密码。
- 用量统计仅记录 token 数、请求数、模型与通道，不存储对话内容。
- 免费车道会发送 OpenCode CLI 格式的身份字段，并非官方客户端；请按自身场景评估服务条款风险。付费/Go 订阅模型请使用 `mode: official` 的账号 OAuth 通道。

## 许可

MIT
