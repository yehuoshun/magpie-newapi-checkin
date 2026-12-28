import { finiteNumber, nonEmptyString } from "./http.mjs"

function siteNameFromUrl(baseUrl) {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, "").replace(/^api\./, "")
    if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) return hostname
    const parts = hostname.split(".").filter(Boolean)
    if (parts.length <= 1) return parts[0]
    const suffixLength = parts.length >= 3 && ["co.uk", "com.cn", "com.hk", "com.tw", "net.cn", "org.cn"].includes(parts.slice(-2).join(".")) ? 2 : 1
    return parts[parts.length - suffixLength - 1] || parts[0]
  } catch { return undefined }
}

export function defaultAccountLabel(baseUrl, username, explicitLabel) {
  const custom = nonEmptyString(explicitLabel)
  if (custom) return custom
  const accountName = nonEmptyString(username) || "账号"
  const site = siteNameFromUrl(baseUrl)
  return site ? `${site}/${accountName}` : accountName
}

export function accountOf(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const baseUrl = nonEmptyString(metadata.baseUrl)
  const username = nonEmptyString(metadata.username)
  return {
    ...metadata,
    token: nonEmptyString(metadata.token) || nonEmptyString(auth?.key),
    baseUrl,
    userId: finiteNumber(metadata.userId),
    username,
    label: defaultAccountLabel(baseUrl, username, metadata.label),
  }
}

export function profileFrom(data) {
  const root = data && typeof data === "object" ? data : {}
  const first = root.data && typeof root.data === "object" ? root.data : root
  const profile = first.user && typeof first.user === "object" ? first.user : first
  return {
    id: finiteNumber(profile?.id ?? profile?.user_id ?? profile?.userId),
    username: nonEmptyString(profile?.username ?? profile?.name ?? profile?.display_name),
    quota: finiteNumber(profile?.quota ?? profile?.remain_quota ?? profile?.remaining_quota ?? profile?.balance),
    usedQuota: finiteNumber(profile?.used_quota ?? profile?.usedQuota ?? profile?.used ?? profile?.used_balance),
    quotaPerUnit: finiteNumber(profile?.quota_per_unit ?? profile?.quotaPerUnit ?? root?.quota_per_unit),
  }
}

export function usd(value) {
  const number = finiteNumber(value)
  if (number === undefined) return ""
  if (number === 0) return "$0.00"
  if (number > 0 && number < 0.01) return "<$0.01"
  return `$${number.toFixed(2)}`
}

export function jwtUserId(token) {
  const text = String(token ?? "")
  if (text.split(".").length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(text.split(".")[1], "base64url").toString("utf8"))
    return finiteNumber(payload.id ?? payload.user_id ?? payload.userId)
  } catch { return undefined }
}
