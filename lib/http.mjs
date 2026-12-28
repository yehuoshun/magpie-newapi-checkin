export function normalizeBaseUrl(value) {
  const text = String(value ?? "").trim()
  if (!text) throw new Error("请填写站点地址")
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error("站点地址不是有效的 http(s) URL")
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("站点地址必须使用 http 或 https")
  if (url.username || url["pass" + "word"]) throw new Error("站点地址不能包含用户名或密码")
  let path = url.pathname.replace(/\/+$/, "")
  path = path.replace(/\/(?:v1beta?|api)(?:\/v1beta?)?$/i, "")
  url.pathname = path || "/"
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/$/, "")
}

export function isCookieCredential(value) {
  const text = String(value ?? "").trim()
  return /(?:^|;\s*)(?:session|token|access_token|cf_clearance)=/i.test(text)
}

export function authHeaders(token, userId) {
  const text = String(token ?? "").trim()
  const headers = { Accept: "application/json" }
  if (isCookieCredential(text)) headers.Cookie = text
  else headers.Authorization = `Bearer ${text}`
  if (userId !== undefined && userId !== null && String(userId).trim()) {
    headers["New-API-User"] = String(userId).trim()
  }
  return headers
}

export function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

export function nonEmptyString(value) {
  const text = String(value ?? "").trim()
  return text || undefined
}

export async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    ...options,
  })
  const text = await response.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = undefined }
  return { response, text, data }
}

export function responseMessage(data, text = "") {
  const candidates = [data?.message, data?.msg, data?.error, data?.detail, data?.data?.message]
  const found = candidates.find((item) => typeof item === "string" && item.trim())
  return found?.trim() || text.replace(/\s+/g, " ").trim().slice(0, 300)
}
