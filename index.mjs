import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"

import { accountOf, defaultAccountLabel, jwtUserId, profileFrom, usd } from "./lib/auth.mjs"
import { authHeaders, normalizeBaseUrl, nonEmptyString, requestJson, responseMessage } from "./lib/http.mjs"
import { checkin, isCloudflareChallenge } from "./lib/checkin.mjs"
import { ensureService, forwardRequest } from "./lib/backend.mjs"

const PROVIDER = "newapi-checkin"
const PROVIDER_NAME = "New API 签到"
const PLACEHOLDER_API = "https://newapi-checkin.invalid/v1"
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const PAGE_FILE = join(PLUGIN_DIR, "page", "data.js")

function resolveConfigDir(directory) {
  const override = nonEmptyString(process.env.NEWAPI_CHECKIN_CONFIG_DIR)
  if (override && isAbsolute(override)) return override
  if (nonEmptyString(directory) && isAbsolute(directory)) return directory
  return join(homedir(), ".config", "magpie")
}

const PROMPTS = [
  {
    type: "text",
    key: "baseUrl",
    message: "New API 站点地址",
    placeholder: "https://api.example.com",
    validate(value) {
      try { normalizeBaseUrl(value); return undefined } catch (error) { return error.message }
    },
  },
  {
    type: "password",
    key: "token",
    message: "访问令牌 / JWT / Cookie",
    placeholder: "New API 个人设置中的访问令牌；不要填 sk- API Key",
    validate(value) {
      return nonEmptyString(value) ? undefined : "请填写访问令牌"
    },
  },
  {
    type: "text",
    key: "userId",
    message: "用户 ID（可选）",
    placeholder: "部分站点要求 New-API-User 时填写",
  },
  {
    type: "text",
    key: "label",
    message: "账号备注（可选）",
    placeholder: "例如 主站",
  },
]

async function verifyAccount(inputs) {
  const baseUrl = normalizeBaseUrl(inputs.baseUrl)
  const token = nonEmptyString(inputs.token)
  const userId = nonEmptyString(inputs.userId) || jwtUserId(token)
  const result = await requestJson(`${baseUrl}/api/user/self`, {
    method: "GET",
    headers: authHeaders(token, userId),
  })
  if (isCloudflareChallenge(result.response, result.text)) {
    return { type: "failed", error: "站点被 Cloudflare 拦截，暂时无法验证访问令牌；请先在网页中完成验证" }
  }
  if (result.response.status === 401) return { type: "failed", error: "访问令牌无效或已过期" }
  if (!result.response.ok) return { type: "failed", error: responseMessage(result.data, result.text) || `站点验证失败（HTTP ${result.response.status}）` }
  const profile = profileFrom(result.data)
  if (inputs.userId && profile.id && String(profile.id) !== String(inputs.userId).trim()) {
    return { type: "failed", error: `用户 ID 与访问令牌不匹配：令牌属于 #${profile.id}` }
  }
  return {
    type: "success",
    key: token,
    metadata: {
      baseUrl,
      userId: profile.id ?? userId,
      username: profile.username,
      label: defaultAccountLabel(baseUrl, profile.username, inputs.label),
      quotaPerUnit: profile.quotaPerUnit ?? 500000,
    },
  }
}

const server = async ({ client, directory } = {}, options = {}) => {
  const configDir = resolveConfigDir(directory)
  ensureService({ configDir, pageFile: PAGE_FILE }).then(async (service) => {
    if (options?.request) {
      try {
        await forwardRequest(service, options.request)
      } catch (error) {
        console.error(`[${PROVIDER}] 转发页面请求失败: ${String(error?.message || error).slice(0, 300)}`)
      }
    }
  }).catch((error) => {
    console.error(`[${PROVIDER}] 后台服务不可用: ${String(error?.message || error).slice(0, 300)}`)
  })

  return {
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: PROVIDER_NAME,
      npm: "@ai-sdk/openai-compatible",
      api: PLACEHOLDER_API,
      models: {},
    }
  },

  auth: {
    provider: PROVIDER,
    methods: [{
      type: "api",
      keyless: true,
      label: "添加 New API 账号",
      prompts: PROMPTS,
      async authorize(inputs) {
        try {
          const result = await verifyAccount(inputs)
          if (result.type === "success") {
            try {
              await client?.tui?.showToast?.({
                body: { title: PROVIDER_NAME, message: "账号验证成功", variant: "info" },
              })
            } catch {}
          }
          return result
        } catch (error) {
          return { type: "failed", error: String(error.message || error).slice(0, 300) }
        }
      },
    }],

    async usage(getAuth) {
      const account = accountOf(await getAuth())
      if (!account.baseUrl || !account.token) return { error: "账号未登录", windows: [] }
      try {
        const result = await requestJson(`${account.baseUrl}/api/user/self`, {
          method: "GET",
          headers: authHeaders(account.token, account.userId),
        })
        if (isCloudflareChallenge(result.response, result.text)) {
          return { error: "Cloudflare 拦截了余额请求，请在站点网页中完成验证", windows: [] }
        }
        if (result.response.status === 401) return { signIn: "expired", error: "访问令牌已过期，请重新登录", windows: [] }
        if (!result.response.ok) return { error: responseMessage(result.data, result.text) || `余额读取失败（HTTP ${result.response.status}）`, windows: [] }
        const profile = profileFrom(result.data)
        const divisor = profile.quotaPerUnit || account.quotaPerUnit || 500000
        return {
          plan: profile.username || account.label || "New API",
          balance: usd((profile.quota ?? 0) / divisor),
          windows: [],
        }
      } catch (error) {
        return { error: String(error.message || error).slice(0, 300), windows: [] }
      }
    },

    async checkin(getAuth) {
      const account = accountOf(await getAuth())
      if (!account.baseUrl || !account.token) return { outcome: "failed", message: "账号未登录" }
      try { return await checkin(account) } catch (error) {
        return { outcome: "failed", message: String(error.message || error).slice(0, 300) }
      }
    },
  },
  }
}

export default { id: PROVIDER, server }
