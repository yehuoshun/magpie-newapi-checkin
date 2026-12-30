import { createServer } from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { homedir, hostname } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"

import { accountOf, profileFrom } from "./auth.mjs"
import { authHeaders, normalizeBaseUrl, requestJson, responseMessage } from "./http.mjs"
import { checkin, fetchCheckinStatus, isCloudflareChallenge, localizeCheckinMessage } from "./checkin.mjs"
import { accountId, maskedId, normalizeOutcome, safeMessage } from "./page-state.mjs"

export const PROVIDER = "newapi-checkin"
export const SERVICE_NAME = "newapi-checkin-backend"
export const SERVICE_VERSION = "1.0.0"
export const REQUEST_TTL_MS = 10 * 60_000
export const MAX_RECEIPTS = 60

const MAX_BODY_BYTES = 64 * 1024
const MAX_REQUESTS_IN_MEMORY = 500
const MAX_BALANCE_IN_FLIGHT = 4
const SERVICE_HEADER = "x-newapi-checkin"
const AUTH_FILE = "plugin-auth.json"
const LOCK_FILE = "newapi-checkin-service.json"
const LOG_FILE = "newapi-checkin-service.log"
const ALLOWED_ACTIONS = new Set(["snapshot", "checkin", "openSite"])

function iso(ms) {
  return new Date(ms).toISOString()
}

function sameLocalDay(value, ms) {
  if (typeof value !== "string") return false
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return false
  const a = new Date(parsed)
  const b = new Date(ms)
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function defaultConfigDir() {
  return join(homedir(), ".config", "magpie")
}

function defaultLockFile(configDir) {
  return join(configDir, LOCK_FILE)
}

function readLock(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function acquireLock(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600)
      try {
        writeFileSync(fd, JSON.stringify(data, null, 2))
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      const existing = readLock(file)
      if (existing && pidAlive(existing.pid)) return false
      try {
        unlinkSync(file)
      } catch (unlinkError) {
        if (unlinkError?.code !== "ENOENT") throw unlinkError
      }
    }
  }
  return false
}

function writeOwnLock(file, data) {
  const existing = readLock(file)
  if (existing && existing.secret && existing.secret !== data.secret) return false
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
  return true
}

function releaseLock(file, secret) {
  const existing = readLock(file)
  if (!existing || existing.secret !== secret || existing.pid !== process.pid) return
  try {
    unlinkSync(file)
  } catch {}
}

export function readAccounts(configDir) {
  const file = join(configDir, AUTH_FILE)
  let data
  try {
    data = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error("无法读取 Magpie 登录数据（plugin-auth.json）")
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Magpie 登录数据格式无效")
  }
  const accounts = []
  for (const [spec, raw] of Object.entries(data)) {
    if (spec !== PROVIDER && !spec.startsWith(`${PROVIDER}#`)) continue
    if (!raw || typeof raw !== "object") continue
    const slot = spec === PROVIDER ? "" : spec.slice(PROVIDER.length + 1)
    let account
    try {
      account = accountOf({ key: raw.key, metadata: raw.metadata })
    } catch {
      continue
    }
    if (!account.baseUrl || !account.token) continue
    let baseUrl
    try {
      baseUrl = normalizeBaseUrl(account.baseUrl)
    } catch {
      continue
    }
    const normalized = { ...account, baseUrl, slot }
    let id
    try {
      id = accountId(normalized, slot)
    } catch {
      continue
    }
    accounts.push({ id, slot, account: normalized })
  }
  return accounts
}

export function readSnapshotFile(file) {
  try {
    const text = readFileSync(file, "utf8").trim()
    const prefix = "globalThis.NEWAPI_CHECKIN ="
    if (!text.startsWith(prefix)) return null
    let json = text.slice(prefix.length).trim()
    if (json.endsWith(";")) json = json.slice(0, -1).trim()
    const value = JSON.parse(json)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

function writeJsonScript(file, value) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`)
  const text = `globalThis.NEWAPI_CHECKIN = ${JSON.stringify(value, null, 2)};\n`
  try {
    writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {}
    throw error
  }
}

function normalizeAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return NaN
}

function validateRequest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "请求格式无效" }
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  if (!id || id.length > 200) return { error: "请求 id 无效" }
  const action = raw.action
  if (!ALLOWED_ACTIONS.has(action)) return { error: "不支持的请求类型" }
  const at = normalizeAt(raw.at)
  if (!Number.isFinite(at)) return { error: "请求时间戳无效" }
  return {
    request: {
      id,
      action,
      at,
      ...(typeof raw.accountId === "string" && raw.accountId ? { accountId: raw.accountId } : {}),
      ...(raw.all === true ? { all: true } : {}),
    },
  }
}

export function createBackend(options = {}) {
  const configDir = resolve(options.configDir || defaultConfigDir())
  const pageFileOption = options.pageFile ? resolve(options.pageFile) : null
  const lockFile = options.lockFile ? resolve(options.lockFile) : null
  const secret = options.secret || null
  const checkinFn = options.checkinFn || checkin
  const now = options.now || (() => Date.now())
  const requestTimeoutMs = options.requestTimeoutMs || 15000

  const state = {
    accounts: new Map(),
    receipts: [],
    receiptsById: new Map(),
    revision: 0,
    serviceId: randomUUID(),
    startedAt: iso(now()),
    fetchedAt: null,
    snapshotError: null,
    checkinRuns: new Map(),
    requests: new Map(),
    pageFile: pageFileOption,
    lockFile,
    secret,
    port: 0,
    stale: false,
    lastPublishError: null,
  }

  function refreshAccounts() {
    let list
    try {
      list = readAccounts(configDir)
      state.snapshotError = null
    } catch (error) {
      state.snapshotError = safeMessage(error, "读取账号配置失败")
      return false
    }
    const next = new Map()
    for (const { id, slot, account } of list) {
      const prev = state.accounts.get(id)
      next.set(id, {
        id,
        slot,
        account,
        balance: prev?.balance ?? null,
        balanceError: prev?.balanceError,
        checkin: prev?.checkin ? { ...prev.checkin } : { status: "idle" },
      })
    }
    state.accounts = next
    return true
  }

  function seedFromPageFile() {
    if (!state.pageFile || !existsSync(state.pageFile)) return
    const existing = readSnapshotFile(state.pageFile)
    if (!existing) return
    if (Number.isFinite(existing.revision)) state.revision = Math.max(state.revision, existing.revision)
    if (typeof existing.fetchedAt === "string") state.fetchedAt = existing.fetchedAt
    if (Array.isArray(existing.receipts)) {
      state.receipts = existing.receipts.slice(-MAX_RECEIPTS)
      for (const receipt of state.receipts) {
        if (receipt && typeof receipt.id === "string") state.receiptsById.set(receipt.id, receipt)
      }
    }
    const publicAccounts = Array.isArray(existing.accounts) ? existing.accounts : []
    for (const entry of state.accounts.values()) {
      const prev = publicAccounts.find((item) => item && item.id === entry.id)
      if (!prev) continue
      if (prev.checkin && typeof prev.checkin === "object") entry.checkin = { ...prev.checkin }
      if (Number.isFinite(prev.balance)) entry.balance = prev.balance
      if (typeof prev.error === "string" && prev.error) entry.balanceError = prev.error
    }
  }

  function findReceipt(id) {
    const known = state.receiptsById.get(id)
    if (known) return known
    return state.receipts.find((receipt) => receipt && receipt.id === id)
  }

  function recordReceipt(receipt) {
    state.receipts.push(receipt)
    if (state.receipts.length > MAX_RECEIPTS) state.receipts.splice(0, state.receipts.length - MAX_RECEIPTS)
    state.receiptsById.set(receipt.id, receipt)
    while (state.receiptsById.size > MAX_REQUESTS_IN_MEMORY) {
      const oldest = state.receiptsById.keys().next().value
      state.receiptsById.delete(oldest)
    }
  }

  function publicAccount(entry) {
    const account = entry.account
    const checkinState = entry.checkin && typeof entry.checkin === "object" ? entry.checkin : { status: "idle" }
    const checkinPublic = { status: checkinState.status || "idle" }
    if (checkinState.message && checkinPublic.status === "claimed") checkinPublic.message = localizeCheckinMessage(checkinState.message)
    else if (checkinState.message) checkinPublic.message = safeMessage(checkinState.message, "签到状态", account.token)
    if (Number.isFinite(checkinState.streak)) checkinPublic.streak = checkinState.streak
    if (Number.isFinite(checkinState.credit)) checkinPublic.credit = checkinState.credit
    if (typeof checkinState.lastAttemptAt === "string") checkinPublic.lastAttemptAt = checkinState.lastAttemptAt
    return {
      id: entry.id,
      label: account.label || account.username || account.baseUrl,
      baseUrl: account.baseUrl,
      maskedId: maskedId(account),
      username: account.username || "New API",
      balance: Number.isFinite(entry.balance) ? entry.balance : null,
      currency: "USD",
      ...(entry.balanceError ? { error: safeMessage(entry.balanceError, "余额读取失败", account.token) } : {}),
      checkin: checkinPublic,
      capabilities: { checkin: true, openSite: true, manualCloudflare: true },
    }
  }

  function snapshotObject(revision) {
    return {
      version: 1,
      revision,
      serviceId: state.serviceId,
      generated: iso(now()),
      fetchedAt: state.fetchedAt || null,
      accounts: [...state.accounts.values()].map(publicAccount),
      receipts: state.receipts.slice(-MAX_RECEIPTS).map((receipt) => ({
        ...receipt,
        ...(Array.isArray(receipt?.results)
          ? { results: receipt.results.map((item) => item?.status === "claimed" && item.message ? { ...item, message: localizeCheckinMessage(item.message) } : item) }
          : {}),
      })),
      ...(state.snapshotError ? { error: state.snapshotError } : {}),
    }
  }

  function publishError() {
    if (state.stale) return "后台服务已被更新的实例替换，请刷新页面后重试"
    return state.lastPublishError || "写入页面数据失败"
  }

  function publish() {
    if (!state.pageFile) return false
    if (state.lockFile && state.secret) {
      const current = readLock(state.lockFile)
      if (!current || current.secret !== state.secret || current.pid !== process.pid) {
        state.stale = true
        return false
      }
    }
    const existing = readSnapshotFile(state.pageFile)
    const nextRevision = Math.max(state.revision + 1, now())
    if (existing && Number.isFinite(existing.revision) && existing.revision >= nextRevision) {
      state.revision = Math.max(state.revision, existing.revision)
      state.stale = true
      return false
    }
    try {
      writeJsonScript(state.pageFile, snapshotObject(nextRevision))
      state.revision = nextRevision
      state.lastPublishError = null
      return true
    } catch (error) {
      state.lastPublishError = safeMessage(error, "写入页面数据失败")
      return false
    }
  }

  async function fetchBalance(entry) {
    const account = entry.account
    try {
      const result = await requestJson(`${account.baseUrl}/api/user/self`, {
        method: "GET",
        headers: authHeaders(account.token, account.userId),
        timeoutMs: requestTimeoutMs,
      })
      if (isCloudflareChallenge(result.response, result.text)) {
        entry.balance = null
        entry.balanceError = "Cloudflare 拦截了余额请求，请在站点网页完成验证"
        return
      }
      if (!result.response.ok) {
        entry.balance = null
        entry.balanceError = safeMessage(responseMessage(result.data, result.text), `余额读取失败（HTTP ${result.response.status}）`, account.token)
        return
      }
      const profile = profileFrom(result.data)
      const divisor = profile.quotaPerUnit || account.quotaPerUnit || 500000
      const quota = Number(profile.quota)
      if (Number.isFinite(quota)) {
        entry.balance = quota / divisor
        entry.balanceError = undefined
      } else {
        entry.balance = null
        entry.balanceError = "站点未返回余额"
      }
    } catch (error) {
      entry.balance = null
      entry.balanceError = safeMessage(error, "余额读取失败", account.token)
    }
  }

  async function syncSiteCheckinStatus(entry) {
    try {
      const status = await fetchCheckinStatus(entry.account, { timeoutMs: requestTimeoutMs })
      if (!status) return
      const { checkedIn, streak } = status
      const previous = entry.checkin && typeof entry.checkin === "object" ? entry.checkin : {}
      const current = now()
      const resolved = Number.isFinite(streak) ? streak : (Number.isFinite(previous.streak) ? previous.streak : undefined)
      const streakField = resolved === undefined ? {} : { streak: resolved }
      if (checkedIn === false) {
        // 站点明确表示今天未签到：清掉跨天残留的已签到状态，避免按钮一直禁用。
        // 当天刚签到的结果不清除，防止站点状态同步延迟误伤。
        if (["done", "claimed"].includes(previous.status) && !sameLocalDay(previous.lastAttemptAt, current)) {
          entry.checkin = { status: "idle", ...streakField }
        } else if (Number.isFinite(streak)) {
          entry.checkin = { ...previous, ...streakField }
        }
        return
      }
      if (previous.status === "claimed" && sameLocalDay(previous.lastAttemptAt, current)) {
        if (Number.isFinite(streak)) entry.checkin = { ...previous, streak }
        return
      }
      entry.checkin = {
        status: "done",
        message: "今天已在站点签到",
        lastAttemptAt: previous.lastAttemptAt || iso(current),
        ...streakField,
      }
    } catch {}
  }

  async function fetchBalances({ syncCheckin = true } = {}) {
    const entries = [...state.accounts.values()]
    let index = 0
    async function worker() {
      while (index < entries.length) {
        const entry = entries[index++]
        await Promise.all([fetchBalance(entry), syncCheckin ? syncSiteCheckinStatus(entry) : Promise.resolve()])
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_BALANCE_IN_FLIGHT, entries.length) }, worker))
  }

  async function runCheckin(entry) {
    const active = state.checkinRuns.get(entry.id)
    if (active) return active
    const run = (async () => {
      const startedAt = iso(now())
      entry.checkin = { status: "in_progress", message: "正在签到", lastAttemptAt: startedAt }
      publish()
      let result
      try {
        const outcome = normalizeOutcome(await checkinFn(entry.account), entry.account.token)
        entry.checkin = { ...outcome, lastAttemptAt: startedAt }
        result = { accountId: entry.id, ...outcome }
        if (outcome.status === "claimed" && !Number.isFinite(outcome.streak)) {
          // New API 原生签到回执不含连续天数，补一次只读状态查询来推算连续打卡日。
          await syncSiteCheckinStatus(entry)
          if (Number.isFinite(entry.checkin?.streak)) result = { ...result, streak: entry.checkin.streak }
        }
      } catch (error) {
        const message = safeMessage(error, "请求失败", entry.account.token)
        entry.checkin = { status: "failed", message, lastAttemptAt: startedAt }
        result = { accountId: entry.id, status: "failed", message }
      }
      publish()
      return result
    })()
    state.checkinRuns.set(entry.id, run)
    try {
      return await run
    } finally {
      state.checkinRuns.delete(entry.id)
    }
  }

  async function performSnapshot(request = {}) {
    if (!refreshAccounts()) {
      return { ok: false, error: state.snapshotError || "读取账号配置失败" }
    }
    if (request.accountId) {
      // 单站点刷新：只读取该站点的余额与签到状态，不触碰其他账号。
      const entry = state.accounts.get(request.accountId)
      if (!entry) return { ok: false, error: "未知账号" }
      await Promise.all([fetchBalance(entry), syncSiteCheckinStatus(entry)])
      state.fetchedAt = iso(now())
      return { ok: true, accountId: entry.id, fetchedAt: state.fetchedAt }
    }
    await fetchBalances()
    state.fetchedAt = iso(now())
    return { ok: true, fetchedAt: state.fetchedAt }
  }

  async function performCheckin(request, base) {
    refreshAccounts()
    if (state.snapshotError) return { ...base, ok: false, error: state.snapshotError }
    let ids
    if (request.all === true) {
      ids = [...state.accounts.keys()]
    } else if (request.accountId) {
      if (!state.accounts.has(request.accountId)) return { ...base, ok: false, error: "未知账号" }
      ids = [request.accountId]
    } else {
      return { ...base, ok: false, error: "需要 accountId 或 all=true" }
    }
    const results = []
    for (const id of ids) {
      const entry = state.accounts.get(id)
      if (entry) results.push(await runCheckin(entry))
    }
    await fetchBalances({ syncCheckin: false })
    state.fetchedAt = iso(now())
    return { ...base, ok: true, results }
  }

  function performOpenSite(request, base) {
    refreshAccounts()
    if (state.snapshotError) return { ...base, ok: false, error: state.snapshotError }
    const entry = state.accounts.get(request.accountId)
    if (!entry) return { ...base, ok: false, error: "未知账号" }
    return { ...base, ok: true, baseUrl: entry.account.baseUrl }
  }

  async function processRequest(request) {
    const existing = findReceipt(request.id)
    if (existing) return existing
    const active = state.requests.get(request.id)
    if (active) return active
    const promise = (async () => {
      const base = { id: request.id, action: request.action, at: request.at }
      let receipt
      try {
        if (request.action === "snapshot") {
          const result = await performSnapshot(request)
          receipt = { ...base, ...result }
        } else if (request.action === "checkin") {
          receipt = await performCheckin(request, base)
        } else {
          receipt = performOpenSite(request, base)
        }
      } catch (error) {
        receipt = { ...base, ok: false, error: safeMessage(error, "请求失败") }
      }
      receipt.finishedAt = iso(now())
      recordReceipt(receipt)
      if (!publish()) {
        receipt.ok = false
        receipt.error = publishError()
      }
      return receipt
    })()
    state.requests.set(request.id, promise)
    try {
      return await promise
    } finally {
      state.requests.delete(request.id)
    }
  }

  async function request(raw) {
    const checked = validateRequest(raw)
    if (checked.error) return { status: 400, body: { error: checked.error } }
    const current = now()
    if (current - checked.request.at > REQUEST_TTL_MS) {
      return { status: 400, body: { error: "请求已过期", code: "request_expired" } }
    }
    if (checked.request.at - current > 60_000) {
      return { status: 400, body: { error: "请求时间戳来自未来" } }
    }
    const receipt = await processRequest(checked.request)
    return { status: 200, body: receipt }
  }

  async function initialize() {
    refreshAccounts()
    seedFromPageFile()
    publish()
    if (state.accounts.size > 0) {
      fetchBalances().then(() => {
        state.fetchedAt = iso(now())
        publish()
      }).catch(() => {})
    }
  }

  async function refresh() {
    refreshAccounts()
    seedFromPageFile()
    if (state.snapshotError) {
      publish()
      return false
    }
    await fetchBalances()
    state.fetchedAt = iso(now())
    return publish()
  }

  function setPageFile(file) {
    if (typeof file !== "string" || !isAbsolute(file)) throw new Error("pageFile 必须是绝对路径")
    state.pageFile = file
    return publish()
  }

  function send(res, statusCode, value) {
    const text = JSON.stringify(value)
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    res.end(text)
  }

  function readBody(req) {
    return new Promise((resolvePromise, reject) => {
      let size = 0
      const chunks = []
      req.on("data", (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          const error = new Error("请求体过大")
          error.statusCode = 413
          reject(error)
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on("end", () => resolvePromise(chunks.length ? Buffer.concat(chunks).toString("utf8") : ""))
      req.on("error", reject)
    })
  }

  async function handleHttp(req, res) {
    try {
      const host = String(req.headers.host || "").toLowerCase()
      if (state.port && host !== `127.0.0.1:${state.port}` && host !== `localhost:${state.port}`) {
        return send(res, 403, { error: "forbidden" })
      }
      const origin = req.headers.origin
      if (origin && origin !== `http://127.0.0.1:${state.port}` && origin !== `http://localhost:${state.port}`) {
        return send(res, 403, { error: "forbidden" })
      }
      if (state.secret && req.headers[SERVICE_HEADER] !== state.secret) {
        return send(res, 401, { error: "unauthorized" })
      }
      const url = new URL(req.url || "/", "http://127.0.0.1")
      if (req.method === "GET" && url.pathname === "/api/status") {
        return send(res, 200, {
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          pid: process.pid,
          serviceId: state.serviceId,
          revision: state.revision,
          startedAt: state.startedAt,
          accounts: state.accounts.size,
          stale: state.stale,
        })
      }
      if (req.method === "POST" && url.pathname === "/api/page-target") {
        let body
        try {
          body = JSON.parse(await readBody(req) || "{}")
        } catch (error) {
          return send(res, error?.statusCode || 400, { error: error?.statusCode === 413 ? "请求体过大" : "请求体格式无效" })
        }
        if (typeof body?.pageFile !== "string" || !isAbsolute(body.pageFile)) {
          return send(res, 400, { error: "pageFile 必须是绝对路径" })
        }
        const published = setPageFile(body.pageFile)
        if (!published) return send(res, 409, { error: publishError() })
        return send(res, 200, { ok: true, pageFile: state.pageFile })
      }
      if (req.method === "POST" && url.pathname === "/api/request") {
        let body
        try {
          body = JSON.parse(await readBody(req) || "{}")
        } catch (error) {
          return send(res, error?.statusCode || 400, { error: error?.statusCode === 413 ? "请求体过大" : "请求体格式无效" })
        }
        const result = await request(body?.request)
        return send(res, result.status, result.body)
      }
      return send(res, 404, { error: "not found" })
    } catch (error) {
      console.error(`[${SERVICE_NAME}] HTTP 处理失败: ${safeMessage(error, "HTTP 处理失败")}`)
      try {
        send(res, 500, { error: "internal_error" })
      } catch {}
    }
  }

  return {
    state,
    serviceId: state.serviceId,
    refreshAccounts,
    seedFromPageFile,
    publish,
    refresh,
    initialize,
    setPageFile,
    request,
    handleHttp,
    readSnapshotFile,
  }
}

const WINDOWS_LAUNCH = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$environment = [string[]] ([Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16] 0; EnvironmentVariables = $environment }
$command = '"' + $env:ComSpec + '" /d /v:on /s /c ""!NEWAPI_CHECKIN_EXECUTABLE!" "!NEWAPI_CHECKIN_ENTRY!" >> "!NEWAPI_CHECKIN_LOG!" 2>&1"'
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; ProcessStartupInformation = $startup }
if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create: $($result.ReturnValue)" }
`

function readServiceLock(lockFile) {
  const lock = readLock(lockFile)
  if (!lock || !Number.isInteger(lock.port) || lock.port <= 0 || typeof lock.secret !== "string" || !lock.secret) return null
  return {
    ...lock,
    baseUrl: `http://127.0.0.1:${lock.port}`,
  }
}

async function probeService(service, timeoutMs = 1200) {
  try {
    const response = await fetch(`${service.baseUrl}/api/status`, {
      headers: { [SERVICE_HEADER]: service.secret },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const value = await response.json()
    return value?.service === SERVICE_NAME
  } catch {
    return false
  }
}

async function waitForService(lockFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const service = readServiceLock(lockFile)
    if (service && await probeService(service, 700)) return service
    await delay(120)
  }
  return null
}

async function postPageTarget(service, pageFile) {
  let response
  try {
    response = await fetch(`${service.baseUrl}/api/page-target`, {
      method: "POST",
      headers: { [SERVICE_HEADER]: service.secret, "content-type": "application/json" },
      body: JSON.stringify({ pageFile }),
      signal: AbortSignal.timeout(3000),
    })
  } catch (error) {
    throw new Error(`后台服务连接失败：${safeMessage(error, "连接后台服务失败")}`)
  }
  if (!response.ok) {
    const value = await response.json().catch(() => null)
    throw new Error(value?.error || `后台服务拒绝页面数据路径（HTTP ${response.status}）`)
  }
}

async function spawnService({ configDir, pageFile, secret, lockFile, entry }) {
  const logFile = join(configDir, LOG_FILE)
  mkdirSync(configDir, { recursive: true })
  const env = {
    ...process.env,
    NEWAPI_CHECKIN_CONFIG_DIR: configDir,
    NEWAPI_CHECKIN_PAGE_FILE: pageFile,
    NEWAPI_CHECKIN_SECRET: secret,
    NEWAPI_CHECKIN_LOCK_FILE: lockFile,
  }
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LAUNCH], {
      windowsHide: true,
      timeout: 8000,
      env: {
        ...env,
        NEWAPI_CHECKIN_EXECUTABLE: process.execPath,
        NEWAPI_CHECKIN_ENTRY: entry,
        NEWAPI_CHECKIN_LOG: logFile,
      },
    })
  } else {
    const log = openSync(logFile, "a", 0o600)
    const child = spawn(process.execPath, [entry], { detached: true, stdio: ["ignore", log, log], env })
    closeSync(log)
    child.unref()
  }
}

export async function ensureService({ configDir, pageFile, lockFile, entry } = {}) {
  if (typeof configDir !== "string" || !isAbsolute(configDir)) throw new Error("配置目录必须是绝对路径")
  if (typeof pageFile !== "string" || !isAbsolute(pageFile)) throw new Error("页面数据文件必须是绝对路径")
  const resolvedConfigDir = resolve(configDir)
  const resolvedPageFile = resolve(pageFile)
  const resolvedLockFile = resolve(lockFile || defaultLockFile(resolvedConfigDir))
  const resolvedEntry = entry || fileURLToPath(import.meta.url)

  const existing = readServiceLock(resolvedLockFile)
  if (existing && await probeService(existing, 1200)) {
    await postPageTarget(existing, resolvedPageFile)
    return existing
  }
  if (existing && pidAlive(existing.pid)) {
    const waited = await waitForService(resolvedLockFile, 1500)
    if (waited) {
      await postPageTarget(waited, resolvedPageFile)
      return waited
    }
  }
  const secret = randomBytes(24).toString("hex")
  await spawnService({
    configDir: resolvedConfigDir,
    pageFile: resolvedPageFile,
    secret,
    lockFile: resolvedLockFile,
    entry: resolvedEntry,
  })
  const service = await waitForService(resolvedLockFile, 9000)
  if (!service) throw new Error(`后台服务未能启动，请查看日志：${join(resolvedConfigDir, LOG_FILE)}`)
  await postPageTarget(service, resolvedPageFile)
  return service
}

export async function forwardRequest(service, request, { timeoutMs = 120_000 } = {}) {
  let response
  try {
    response = await fetch(`${service.baseUrl}/api/request`, {
      method: "POST",
      headers: { [SERVICE_HEADER]: service.secret, "content-type": "application/json" },
      body: JSON.stringify({ request }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`后台服务请求失败：${safeMessage(error, "后台服务请求失败")}`)
  }
  let value = null
  try {
    value = await response.json()
  } catch {}
  if (!response.ok) throw new Error(value?.error || `后台服务返回 HTTP ${response.status}`)
  return value
}

export async function startBackendServer(options = {}) {
  const configDir = resolve(options.configDir || defaultConfigDir())
  const lockFile = resolve(options.lockFile || defaultLockFile(configDir))
  const secret = options.secret || randomBytes(24).toString("hex")
  const backend = createBackend({ ...options, configDir, lockFile, secret })
  const lockData = {
    pid: process.pid,
    secret,
    version: SERVICE_VERSION,
    serviceId: backend.serviceId,
    port: 0,
    startedAt: backend.state.startedAt,
    pageFile: backend.state.pageFile,
    host: hostname(),
  }
  if (!acquireLock(lockFile, lockData)) {
    return { started: false, reason: "already-running" }
  }
  const server = createServer((req, res) => {
    backend.handleHttp(req, res).catch((error) => {
      console.error(`[${SERVICE_NAME}] 请求处理失败: ${safeMessage(error, "请求处理失败")}`)
      try {
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "internal_error" }))
      } catch {}
    })
  })
  try {
    await new Promise((resolvePromise, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolvePromise)
    })
  } catch (error) {
    releaseLock(lockFile, secret)
    throw error
  }
  const port = server.address().port
  backend.state.port = port
  if (!writeOwnLock(lockFile, { ...lockData, port })) {
    await new Promise((resolvePromise) => server.close(resolvePromise))
    return { started: false, reason: "lock-lost" }
  }
  backend.initialize().catch((error) => console.error(`[${SERVICE_NAME}] 初始化失败: ${safeMessage(error, "初始化失败")}`))
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    releaseLock(lockFile, secret)
    await new Promise((resolvePromise) => server.close(resolvePromise))
  }
  return {
    started: true,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    secret,
    lockFile,
    backend,
    server,
    stop,
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()

if (isMain) {
  const configDir = resolve(process.env.NEWAPI_CHECKIN_CONFIG_DIR || defaultConfigDir())
  const pageFile = process.env.NEWAPI_CHECKIN_PAGE_FILE || ""
  const lockFile = resolve(process.env.NEWAPI_CHECKIN_LOCK_FILE || defaultLockFile(configDir))
  const secret = process.env.NEWAPI_CHECKIN_SECRET || randomBytes(24).toString("hex")
  if (!pageFile) {
    console.error(`[${SERVICE_NAME}] 缺少 NEWAPI_CHECKIN_PAGE_FILE`)
    process.exit(1)
  }
  startBackendServer({ configDir, pageFile, lockFile, secret }).then((started) => {
    if (!started.started) {
      console.error(`[${SERVICE_NAME}] 已有后台服务在运行，退出`)
      process.exit(0)
    }
    console.log(`[${SERVICE_NAME}] 已启动 127.0.0.1:${started.port}`)
    const shutdown = async () => {
      try {
        await started.stop()
      } finally {
        process.exit(0)
      }
    }
    process.once("SIGTERM", shutdown)
    process.once("SIGINT", shutdown)
    process.on("exit", () => releaseLock(lockFile, secret))
  }).catch((error) => {
    console.error(`[${SERVICE_NAME}] 启动失败: ${safeMessage(error, "后台服务启动失败")}`)
    process.exit(1)
  })
}
