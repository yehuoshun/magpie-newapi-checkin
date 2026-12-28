import { PageState, resolveAccounts } from "./page-state.mjs"

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

function allowedOrigin(request) {
  const origin = request.headers.get("origin")
  return !origin || origin === "null"
}

function requestPath(request) {
  return new URL(request.url).pathname.replace(/\/+$/, "") || "/"
}

export function createPageService(state) {
  return async function pageService(request) {
    if (!allowedOrigin(request)) return response({ error: "禁止的来源" }, 403)
    const path = requestPath(request)
    if (request.method === "GET" && path === "/api/snapshot") return response(await state.snapshot())
    if (request.method === "POST" && path === "/api/checkin") {
      let body
      try { body = await request.json() } catch { return response({ error: "请求体必须是 JSON" }, 400) }
      if (!body || (body.all !== true && typeof body.accountId !== "string")) return response({ error: "需要 accountId 或 all=true" }, 400)
      try { return response(await state.checkin(body)) } catch (error) {
        return response({ error: String(error.message || error).slice(0, 300) }, error.statusCode || 500)
      }
    }
    if (request.method === "POST" && path === "/api/open-site") {
      let body
      try { body = await request.json() } catch { return response({ error: "请求体必须是 JSON" }, 400) }
      if (!body || typeof body.accountId !== "string") return response({ error: "需要 accountId" }, 400)
      try { return response(state.openSite(body.accountId)) } catch (error) {
        return response({ error: String(error.message || error).slice(0, 300) }, error.statusCode || 500)
      }
    }
    return response({ error: "Not found" }, 404)
  }
}

export async function createPageServiceFromClient(client, options = {}) {
  const accounts = options.accounts || await resolveAccounts(client)
  const state = new PageState(accounts, options)
  return { state, handler: createPageService(state) }
}
