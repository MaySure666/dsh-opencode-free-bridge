// OpenCode 账号设备码 OAuth（RFC 8628 风格），端点取自 OpenCode 官方 provider 实现。
// 只使用本机文件保存 OAuth token，权限 0600；不写入 cordis.patch.yml。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CLIENT_ID = 'opencode-cli'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const REFRESH_SKEW_MS = 120_000

export function authCachePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'cache', 'opencode-free-auth.json')
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  await rename(tmp, path)
}

async function postForm(server, path, params, fetchImpl = fetch) {
  const body = new URLSearchParams(params)
  const res = await fetchImpl(`${server}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': 'dsh-opencode-free-bridge/0.1.0',
    },
    body,
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 纯文本错误 */ }
  return { status: res.status, ok: res.ok, json, text }
}

async function getJson(server, path, token, fetchImpl = fetch) {
  const res = await fetchImpl(`${server}${path}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) return null
  try { return await res.json() } catch { return null }
}

export class OpenCodeOAuthStore {
  constructor({ server = 'https://opencode.ai', path = authCachePath(), fetchImpl = fetch } = {}) {
    this.server = server.replace(/\/+$/, '')
    this.path = path
    this.fetch = fetchImpl
    this.data = { active: null, accounts: {}, pending: null }
    this._loaded = false
    this._refreshing = null
  }

  async load() {
    if (!this._loaded) {
      this.data = await readJson(this.path, { active: null, accounts: {}, pending: null })
      this._loaded = true
    }
    return this.data
  }

  async save() {
    await writeJsonAtomic(this.path, this.data)
  }

  _normalizeServer(input) {
    const url = new URL(input || this.server)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Invalid OpenCode server URL')
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  }

  // 第一步：申请设备码，返回给用户展示的授权链接与一次性验证码。
  async startDeviceLogin({ server = this.server } = {}) {
    const base = this._normalizeServer(server)
    const res = await postForm(base, '/auth/device/code', {
      client_id: CLIENT_ID,
      supports_org_scope: 'true',
    }, this.fetch)
    if (!res.ok || !res.json?.device_code) {
      throw new Error(`Device code request failed: HTTP ${res.status} ${res.text.slice(0, 200)}`)
    }
    const d = res.json
    const verification = new URL(d.verification_uri_complete, `${base}/`)
    const pending = {
      server: base,
      deviceCode: d.device_code,
      userCode: d.user_code,
      verificationUri: verification.href,
      interval: Math.max(1, Number(d.interval) || 5),
      expiresAt: Date.now() + (Number(d.expires_in) || 600) * 1000,
    }
    this.data.pending = pending
    await this.save()
    return {
      userCode: pending.userCode,
      verificationUri: pending.verificationUri,
      expiresAt: pending.expiresAt,
      interval: pending.interval,
    }
  }

  // 第二步：轮询 token 端点；authorization_pending / slow_down 按 RFC 8628 退避。
  async pollDeviceLogin({ signal } = {}) {
    await this.load()
    const pending = this.data.pending
    if (!pending) throw new Error('No pending device login')
    if (Date.now() > pending.expiresAt) {
      this.data.pending = null
      await this.save()
      throw new Error('Device authorization expired')
    }
    let waitSeconds = pending.interval
    while (!signal?.aborted && Date.now() < pending.expiresAt) {
      await new Promise((r) => setTimeout(r, waitSeconds * 1000))
      const res = await postForm(pending.server, '/auth/device/token', {
        grant_type: DEVICE_GRANT,
        device_code: pending.deviceCode,
        client_id: CLIENT_ID,
      }, this.fetch)
      if (res.ok && res.json?.access_token) {
        const account = await this._buildAccount(pending.server, res.json)
        this.data.accounts[account.id] = account
        this.data.active = account.id
        this.data.pending = null
        await this.save()
        return this.publicState()
      }
      const err = res.json?.error
      if (err === 'authorization_pending') continue
      if (err === 'slow_down') { waitSeconds += 5; continue }
      if (err === 'expired_token' || err === 'access_denied') {
        this.data.pending = null
        await this.save()
        throw new Error(`Device authorization failed: ${err}`)
      }
      throw new Error(`Device authorization failed: HTTP ${res.status} ${err || res.text.slice(0, 160)}`)
    }
    throw new Error('Device authorization cancelled or timed out')
  }

  async _buildAccount(server, token) {
    const [user, orgs] = await Promise.all([
      getJson(server, '/api/user', token.access_token, this.fetch),
      getJson(server, '/api/orgs', token.access_token, this.fetch),
    ])
    const orgList = Array.isArray(orgs) ? orgs : []
    const org = token.org_id == null
      ? orgList.sort((a, b) => String(a.name).localeCompare(String(b.name)))[0]
      : orgList.find((o) => o.id === token.org_id)
    return {
      id: user?.id || `acc_${Date.now().toString(36)}`,
      email: user?.email || null,
      orgId: org?.id || token.org_id || null,
      orgName: org?.name || null,
      server,
      access: token.access_token,
      refresh: token.refresh_token,
      expiresAt: Date.now() + (Number(token.expires_in) || 3600) * 1000,
    }
  }

  async getValidToken({ accountId } = {}) {
    await this.load()
    const id = accountId || this.data.active
    const account = id ? this.data.accounts[id] : null
    if (!account) return null
    if (account.expiresAt - Date.now() > REFRESH_SKEW_MS) return account.access
    if (!this._refreshing) {
      this._refreshing = this._refresh(account).finally(() => { this._refreshing = null })
    }
    try {
      return await this._refreshing
    } catch {
      return null
    }
  }

  async _refresh(account) {
    const res = await postForm(account.server, '/auth/device/token', {
      grant_type: 'refresh_token',
      refresh_token: account.refresh,
      client_id: CLIENT_ID,
    }, this.fetch)
    if (!res.ok || !res.json?.access_token) {
      throw new Error(`OpenCode token refresh failed: HTTP ${res.status}`)
    }
    account.access = res.json.access_token
    account.refresh = res.json.refresh_token || account.refresh
    account.expiresAt = Date.now() + (Number(res.json.expires_in) || 3600) * 1000
    if (res.json.org_id) account.orgId = res.json.org_id
    await this.save()
    return account.access
  }

  async revoke(accountId) {
    await this.load()
    const account = this.data.accounts[accountId]
    if (!account) return
    try {
      await postForm(account.server, '/auth/oauth/revoke', {
        token: account.refresh,
        token_type_hint: 'refresh_token',
        client_id: CLIENT_ID,
      }, this.fetch)
    } finally {
      delete this.data.accounts[accountId]
      if (this.data.active === accountId) {
        this.data.active = Object.keys(this.data.accounts)[0] || null
      }
      await this.save()
    }
  }

  async switchAccount(accountId) {
    await this.load()
    if (!this.data.accounts[accountId]) throw new Error('Unknown OpenCode account')
    this.data.active = accountId
    await this.save()
    return this.publicState()
  }

  // 脱敏状态：只返回邮箱、组织与过期时间，永不返回 token。
  publicState() {
    const accounts = Object.values(this.data.accounts).map((a) => ({
      id: a.id,
      email: a.email,
      orgName: a.orgName,
      server: a.server,
      expiresAt: a.expiresAt,
    }))
    return {
      active: this.data.active,
      accounts,
      pending: this.data.pending
        ? {
          userCode: this.data.pending.userCode,
          verificationUri: this.data.pending.verificationUri,
          expiresAt: this.data.pending.expiresAt,
        }
        : null,
    }
  }
}
