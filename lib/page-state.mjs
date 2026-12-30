import { createHash } from "node:crypto"
import { accountOf, profileFrom } from "./auth.mjs"
import { authHeaders, normalizeBaseUrl, requestJson, responseMessage } from "./http.mjs"
import { checkin, localizeCheckinMessage } from "./checkin.mjs"

const MAX_MESSAGE = 300
const CREDENTIAL_PATTERN = /((?:authorization|proxy-authorization|cookie|set-cookie|token|access[_-]?token|api[_-]?key|secret|pass(?:word)?)\s*["']?\s*[:=]\s*["']?\s*(?:bearer\s+)?)[^\s,;"'}]+/gi

function redactCredentials(value, token) {
  const text = String(value ?? "")
    .replace(CREDENTIAL_PATTERN, "$1[已隐藏]")
    .replace(/((?:^|[\s([{,])bearer\s+)[^\s,;"'}]+/gi, "$1[已隐藏]")
  const secret = String(token ?? "")
  return secret ? text.split(secret).join("[已隐藏]") : text
}

export function safeMessage(error, fallback = "请求失败", token) {
  const text = redactCredentials(error?.message || error || fallback, token).replace(/[\r\n]+/g, " ").trim()
  return text.slice(0, MAX_MESSAGE) || fallback
}

function accountKey(account, slot = "") {
  return [slot, account.baseUrl, account.userId ?? "", account.username ?? "", account.label ?? ""].join("|")
}

export function accountId(account, slot = "") {
  return createHash("sha256").update(accountKey(account, slot)).digest("hex").slice(0, 24)
}

export function maskedId(account) {
  const value = account.userId ?? account.username ?? "account"
  const text = String(value)
  if (/^\d+$/.test(text)) return `#${text.slice(0, 2)}••`
  if (text.length <= 3) return `${text.slice(0, 1)}••`
  return `${text.slice(0, 1)}••${text.slice(-2)}`
}

export function normalizeOutcome(outcome, token) {
  const status = outcome?.outcome === "claimed" ? "claimed" : (outcome?.outcome || "failed")
  return {
    status,
    message: safeMessage(status === "claimed" ? localizeCheckinMessage(outcome?.message) : outcome?.message, status === "claimed" ? "签到成功" : "签到失败", token),
    ...(Number.isFinite(outcome?.credit) ? { credit: outcome.credit } : {}),
    ...(Number.isFinite(outcome?.streak) ? { streak: outcome.streak } : {}),
  }
}

export class PageState {
  constructor(accounts = [], { checkinFn = checkin } = {}) {
    this.checkinFn = checkinFn
    this.accounts = new Map()
    this.checkinRuns = new Map()
    this.checkinState = new Map()
    for (const raw of accounts) this.addAccount(raw)
  }

  addAccount(raw) {
    const account = accountOf(raw?.auth || raw)
    if (!account.baseUrl || !account.token) return undefined
    let baseUrl
    try { baseUrl = normalizeBaseUrl(account.baseUrl) } catch { return undefined }
    const normalized = { ...account, baseUrl }
    const id = accountId(normalized)
    this.accounts.set(id, normalized)
    return id
  }

  async snapshot() {
    const accounts = await Promise.all([...this.accounts].map(async ([id, account]) => {
      const state = this.checkinState.get(id) || { status: "unknown" }
      let balance = null
      let balanceError
      try {
        const result = await requestJson(`${account.baseUrl}/api/user/self`, {
          method: "GET", headers: authHeaders(account.token, account.userId),
        })
        if (!result.response.ok) balanceError = safeMessage(responseMessage(result.data, result.text), `余额读取失败（HTTP ${result.response.status}）`, account.token)
        else {
          const profile = profileFrom(result.data)
          const divisor = profile.quotaPerUnit || account.quotaPerUnit || 500000
          const value = Number(profile.quota)
          if (Number.isFinite(value)) balance = value / divisor
          else balanceError = "站点未返回余额"
        }
      } catch (error) { balanceError = safeMessage(error, "余额读取失败", account.token) }
      return {
        id,
        label: account.label || account.baseUrl,
        baseUrl: account.baseUrl,
        username: account.username || "New API",
        maskedId: maskedId(account),
        balance,
        ...(balanceError ? { error: balanceError } : {}),
        currency: "USD",
        checkin: { ...state },
        capabilities: { checkin: true, openSite: true, manualCloudflare: true },
      }
    }))
    return { version: 1, accounts, fetchedAt: new Date().toISOString() }
  }

  openSite(id) {
    const account = this.accounts.get(id)
    if (!account) throw Object.assign(new Error("未知账号"), { statusCode: 404 })
    return { accountId: id, baseUrl: normalizeBaseUrl(account.baseUrl) }
  }

  async runOne(id) {
    const account = this.accounts.get(id)
    if (!account) throw Object.assign(new Error("未知账号"), { statusCode: 404 })
    const active = this.checkinRuns.get(id)
    if (active) return active
    const run = (async () => {
      const started = new Date().toISOString()
      this.checkinState.set(id, { status: "in_progress", lastAttemptAt: started, message: "正在签到" })
      try {
        const outcome = normalizeOutcome(await this.checkinFn(account), account.token)
        const state = { ...outcome, lastAttemptAt: started }
        this.checkinState.set(id, state)
        return { accountId: id, ...outcome }
      } catch (error) {
        const result = { accountId: id, status: "failed", message: safeMessage(error, "请求失败", account.token) }
        this.checkinState.set(id, { ...result, lastAttemptAt: started })
        return result
      } finally { this.checkinRuns.delete(id) }
    })()
    this.checkinRuns.set(id, run)
    return run
  }

  async checkin({ accountId, all } = {}) {
    if (!all && !accountId) throw Object.assign(new Error("需要 accountId 或 all=true"), { statusCode: 400 })
    const ids = all ? [...this.accounts.keys()] : [accountId]
    if (!all && !this.accounts.has(accountId)) throw Object.assign(new Error("未知账号"), { statusCode: 404 })
    const results = []
    for (const id of ids) results.push(await this.runOne(id))
    return { version: 1, results, finishedAt: new Date().toISOString() }
  }
}

export async function resolveAccounts(client) {
  const sources = [
    client?.accounts,
    client?.auth?.accounts,
    typeof client?.getAccounts === "function" ? await client.getAccounts() : undefined,
    typeof client?.auth?.getAccounts === "function" ? await client.auth.getAccounts() : undefined,
  ]
  for (const source of sources) if (Array.isArray(source)) return source
  return []
}
