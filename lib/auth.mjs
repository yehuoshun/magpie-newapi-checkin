import { finiteNumber, nonEmptyString } from "./http.mjs"

export function accountOf(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  return {
    ...metadata,
    token: nonEmptyString(metadata.token) || nonEmptyString(auth?.key),
    baseUrl: nonEmptyString(metadata.baseUrl),
    userId: finiteNumber(metadata.userId),
  }
}

export function profileFrom(data) {
  const profile = data?.data && typeof data.data === "object" ? data.data : data
  return {
    id: finiteNumber(profile?.id ?? profile?.user_id ?? profile?.userId),
    username: nonEmptyString(profile?.username ?? profile?.name ?? profile?.display_name),
    quota: finiteNumber(profile?.quota ?? profile?.remain_quota ?? profile?.balance),
    usedQuota: finiteNumber(profile?.used_quota ?? profile?.usedQuota ?? profile?.used),
    quotaPerUnit: finiteNumber(profile?.quota_per_unit ?? profile?.quotaPerUnit),
  }
}

export function jwtUserId(token) {
  const text = String(token ?? "")
  if (text.split(".").length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(text.split(".")[1], "base64url").toString("utf8"))
    return finiteNumber(payload.id ?? payload.user_id ?? payload.userId)
  } catch { return undefined }
}
