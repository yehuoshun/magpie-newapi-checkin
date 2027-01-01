import { authHeaders, requestJson, responseMessage } from "./http.mjs"

const CF_MARKERS = [
  "just a moment",
  "checking your browser",
  "cf-chl-",
  "challenge-platform",
  "cloudflare",
  "enable javascript and cookies",
  "turnstile",
]

export function isCloudflareChallenge(response, text = "") {
  const marker = response?.headers?.get?.("cf-mitigated")
  if (marker && marker.toLowerCase() === "challenge") return true
  const contentType = response?.headers?.get?.("content-type") || ""
  if (!/html/i.test(contentType) && !/<html/i.test(text)) return false
  const haystack = String(text).toLowerCase()
  return CF_MARKERS.some((item) => haystack.includes(item))
}

export function localizeCheckinMessage(message) {
  const text = String(message ?? "").trim()
  // 站点多半直接回显英文 "Check-in successful"，页面统一显示中文
  if (!text || (!/[\u4e00-\u9fff]/.test(text) && /check[\s-]?in|checked[\s-]?in|success|ok/i.test(text))) return "签到成功"
  return text
}

function outcomeFromPayload(account, response, data, text) {
  const lower = `${responseMessage(data, text)} ${text}`.toLowerCase()
  if (/captcha|turnstile|人机|验证码|cloudflare|just a moment|challenge/.test(lower)) {
    return {
      outcome: "captcha",
      message: `站点要求完成 Cloudflare/验证码验证，请在网页中手动签到\n签到地址：${account.baseUrl}`,
    }
  }
  if (/今日已签到|已经签到|已签到|already.?check|checked.?in/.test(lower) || data?.data?.checked_in_today === true || data?.checked_in_today === true) {
    return { outcome: "done", message: "今天已经签到过了" }
  }
  if (response.status === 401) return { outcome: "failed", message: "访问令牌已失效，请重新登录" }
  if (response.status === 403) return { outcome: "failed", message: responseMessage(data, text) || "没有签到权限" }
  if (response.status === 429) return { outcome: "failed", message: "签到请求被限流，请稍后重试" }
  if (response.status >= 500) return { outcome: "failed", message: `站点暂时不可用（HTTP ${response.status}）` }
  const success = data?.success === true || data?.ok === true || data?.code === 0 || data?.code === 200 || data?.ret === 0 || /签到成功|check.?in.?success|success/.test(lower)
  if (response.ok && success) {
    const reward = data?.data?.quota_awarded ?? data?.data?.reward ?? data?.quota_awarded ?? data?.reward
    const streak = data?.data?.streak ?? data?.data?.continuous_days ?? data?.streak
    return {
      outcome: "claimed",
      message: localizeCheckinMessage(responseMessage(data, text)),
      ...(Number.isFinite(Number(reward)) ? { credit: Number(reward) } : {}),
      ...(Number.isFinite(Number(streak)) ? { streak: Number(streak) } : {}),
    }
  }
  return { outcome: "failed", message: responseMessage(data, text) || `签到失败（HTTP ${response.status}）` }
}

const CHECKIN_PATH = "/api/user/checkin"
const STREAK_FIELDS = ["streak", "continuous_days", "consecutive_days", "continuous_checkin_days", "checkin_streak"]
const MAX_STREAK_DAYS = 366

function pad2(value) {
  return String(value).padStart(2, "0")
}

function localDateKey(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function shiftDateKey(key, days) {
  const [year, month, day] = key.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day + days))
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

function recordDates(records) {
  const dates = new Set()
  if (!Array.isArray(records)) return dates
  for (const item of records) {
    const raw = typeof item === "string" ? item : (item?.checkin_date ?? item?.date ?? item?.checkinDate)
    const key = typeof raw === "string" ? raw.slice(0, 10) : ""
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) dates.add(key)
  }
  return dates
}

function readStreak(...sources) {
  for (const source of sources) {
    if (!source || typeof source !== "object") continue
    for (const key of STREAK_FIELDS) {
      const value = source[key]
      if (value === null || value === undefined || value === "") continue
      const number = Number(value)
      if (Number.isFinite(number) && number >= 0) return Math.floor(number)
    }
  }
  return null
}

async function requestCheckinMonth(account, month, timeoutMs) {
  const suffix = month ? `?month=${encodeURIComponent(month)}` : ""
  const url = `${account.baseUrl}${CHECKIN_PATH}${suffix}`
  const result = await requestJson(url, { method: "GET", headers: authHeaders(account.token, account.userId), timeoutMs })
  if (isCloudflareChallenge(result.response, result.text) || !result.response.ok || result.data?.success === false) return null
  return result.data
}

// GET /api/user/checkin is the read-only status probe in New API; unlike POST it never claims a reward.
// 站点未直接返回连续签到天数时，用签到记录（可跨月回查）按连续打卡日推算。
export async function fetchCheckinStatus(account, { timeoutMs = 15_000, now = Date.now() } = {}) {
  const payload = await requestCheckinMonth(account, "", timeoutMs)
  if (!payload) return null
  const body = payload?.data
  const stats = body?.stats
  let checkedIn = null
  if (stats?.checked_in_today === true || body?.checked_in_today === true || payload?.checked_in_today === true) checkedIn = true
  else if (body && typeof body === "object" && (stats || typeof body.checked_in_today === "boolean")) checkedIn = false
  if (checkedIn === null) return null

  const explicit = readStreak(stats, body, payload)
  if (explicit !== null) return { checkedIn, streak: explicit }

  const firstRecords = stats?.records ?? body?.records
  if (!Array.isArray(firstRecords)) return { checkedIn, streak: null }

  const cache = new Map()
  const today = localDateKey(now)
  cache.set(today.slice(0, 7), recordDates(firstRecords))

  async function datesForMonth(month) {
    if (cache.has(month)) return cache.get(month)
    const monthPayload = await requestCheckinMonth(account, month, timeoutMs)
    const monthStats = monthPayload?.data?.stats
    const records = monthStats?.records ?? monthPayload?.data?.records
    if (!Array.isArray(records)) return null
    const dates = recordDates(records)
    cache.set(month, dates)
    return dates
  }

  // 站点已标记今天签到：今天必算 1 天。只有记录里出现比本地今天更晚的日期（站点时区领先）时才从该日期起算；
  // 不能因为今天的记录尚未落盘就把起点退到昨天，否则会漏算今天。
  let anchor = checkedIn ? today : shiftDateKey(today, -1)
  if (checkedIn) {
    const latest = [...cache.get(today.slice(0, 7))].sort().pop()
    if (latest && latest > today && latest <= shiftDateKey(today, 1)) anchor = latest
  }

  let streak = 0
  let cursor = anchor
  for (let index = 0; index < MAX_STREAK_DAYS; index++) {
    const dates = await datesForMonth(cursor.slice(0, 7))
    if (!dates) break
    if (dates.has(cursor)) {
      streak++
      cursor = shiftDateKey(cursor, -1)
      continue
    }
    // 站点已标记今天签到但记录列表尚未落盘时，至少按今天 1 天计。
    if (index === 0 && checkedIn) {
      streak++
      cursor = shiftDateKey(cursor, -1)
      continue
    }
    break
  }
  return { checkedIn, streak }
}

export async function checkin(account) {
  const url = `${account.baseUrl}${CHECKIN_PATH}`
  const headers = { ...authHeaders(account.token, account.userId), "Content-Type": "application/json" }
  let result = await requestJson(url, { method: "POST", headers, body: "{}" })
  if (isCloudflareChallenge(result.response, result.text)) {
    return {
      outcome: "captcha",
      message: `站点被 Cloudflare 拦截，请在网页中完成验证后手动签到\n签到地址：${account.baseUrl}`,
    }
  }
  if (result.response.status === 404 || result.response.status === 405) {
    result = await requestJson(url, { method: "GET", headers })
    if (isCloudflareChallenge(result.response, result.text)) {
      return {
        outcome: "captcha",
        message: `站点被 Cloudflare 拦截，请在网页中完成验证后手动签到\n签到地址：${account.baseUrl}`,
      }
    }
  }
  return outcomeFromPayload(account, result.response, result.data, result.text)
}
