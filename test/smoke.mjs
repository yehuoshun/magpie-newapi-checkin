import { createServer } from "node:http"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { randomUUID } from "node:crypto"

import {
  REQUEST_TTL_MS,
  ensureService,
  forwardRequest,
  readSnapshotFile,
  startBackendServer,
} from "../lib/backend.mjs"
import { fetchCheckinStatus } from "../lib/checkin.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const workspaceRoot = resolve(here, "..", "..", "..")
const tmpRoot = ctxTmpRoot()
const root = join(tmpRoot, `smoke-${process.pid}-${randomUUID().slice(0, 8)}`)
const configDir = join(root, "config")
const pageFile = join(root, "page", "data.js")
const pageFile2 = join(root, "page2", "data.js")
const pageHtml = readFileSync(join(here, "..", "page", "index.html"), "utf8")
const pageStyle = readFileSync(join(here, "..", "page", "style.css"), "utf8")
const pageApp = readFileSync(join(here, "..", "page", "app.js"), "utf8")
const lockFile = join(root, "service.json")
const secret = "smoke-secret"
mkdirSync(configDir, { recursive: true })

function ctxTmpRoot() {
  if (process.env.MAGPIE_SMOKE_TMP_DIR) return resolve(process.env.MAGPIE_SMOKE_TMP_DIR)
  return join(workspaceRoot, "tmp", "magpie-newapi-checkin")
}

const fakeTokens = {
  claimed: "mock-token-claimed",
  captcha: "mock-token-captcha",
  done: "mock-token-done",
  failed: "mock-token-failed",
}
const calls = { checkin: {}, self: {}, status: 0, statusByToken: {}, order: [] }
const manualChecked = new Set()
const userByToken = {
  [fakeTokens.claimed]: { id: 101, username: "mock-alice" },
  [fakeTokens.captcha]: { id: 102, username: "mock-bob" },
  [fakeTokens.done]: { id: 103, username: "mock-carol" },
  [fakeTokens.failed]: { id: 104, username: "mock-dave" },
}

function countCall(token) {
  calls.checkin[token] = (calls.checkin[token] || 0) + 1
  calls.order.push(token)
}

function dateKey(offsetDays = 0) {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function mockRecords(token) {
  let offsets = []
  if (token === fakeTokens.done) offsets = [-1, -2, -3]
  else if (token === fakeTokens.captcha) offsets = manualChecked.has(token) ? [0, -1] : [-1]
  return offsets.map((offset) => ({ checkin_date: dateKey(offset), quota_awarded: 100 }))
}

const fake = createServer(async (req, res) => {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")
  if (req.method === "POST" && req.url === "/__mock/manual-checkin") {
    manualChecked.add(token)
    res.writeHead(200, { "content-type": "application/json" })
    return res.end(JSON.stringify({ ok: true }))
  }
  if (req.method === "GET" && req.url.startsWith("/api/user/checkin")) {
    calls.status++
    calls.statusByToken[token] = (calls.statusByToken[token] || 0) + 1
    const month = new URL(req.url, "http://mock").searchParams.get("month") || dateKey(0).slice(0, 7)
    const records = mockRecords(token).filter((item) => item.checkin_date.startsWith(month))
    res.writeHead(200, { "content-type": "application/json" })
    return res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: manualChecked.has(token), records } } }))
  }
  if (req.method === "GET" && req.url === "/api/user/self") {
    const user = userByToken[token]
    if (!user) {
      res.writeHead(401, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: false, message: "unauthorized" }))
    }
    calls.self[token] = (calls.self[token] || 0) + 1
    const balanceQuota = 1250000 + ((calls.checkin[token] || 0) + (manualChecked.has(token) ? 1 : 0)) * 100000
    const payload = token === fakeTokens.failed
      ? { success: true, data: { id: user.id, username: user.username } }
      : { success: true, data: { id: user.id, username: user.username, quota: balanceQuota, quota_per_unit: 500000 } }
    res.writeHead(200, { "content-type": "application/json" })
    return res.end(JSON.stringify(payload))
  }
  if (req.method === "POST" && req.url === "/api/user/checkin") {
    countCall(token)
    await new Promise((resolve) => setTimeout(resolve, 40))
    if (token === fakeTokens.captcha) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return res.end("<!doctype html><html><head><title>Just a moment</title></head><body>Cloudflare challenge</body></html>")
    }
    if (token === fakeTokens.failed) {
      res.writeHead(500, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: false, message: "站点暂时不可用" }))
    }
    res.writeHead(200, { "content-type": "application/json" })
    if (token === fakeTokens.done) {
      return res.end(JSON.stringify({ success: false, message: "Already checked in today" }))
    }
    return res.end(JSON.stringify({ success: true, message: "Check-in successful", data: { quota_awarded: 100000, streak: 7 } }))
  }
  res.writeHead(404, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: "not found" }))
})

await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve))
const baseUrl = `http://127.0.0.1:${fake.address().port}`
const auth = {
  "newapi-checkin": {
    type: "api",
    key: fakeTokens.claimed,
    metadata: { baseUrl, userId: 101, username: "mock-alice", label: "mock-claimed", quotaPerUnit: 500000 },
  },
  "newapi-checkin#slotB": {
    type: "api",
    key: fakeTokens.captcha,
    metadata: { baseUrl, userId: 102, username: "mock-bob", label: "mock-captcha" },
  },
  "newapi-checkin#slotC": {
    type: "api",
    key: fakeTokens.done,
    metadata: { baseUrl, userId: 103, username: "mock-carol", label: "mock-done" },
  },
  "newapi-checkin#slotD": {
    type: "api",
    key: fakeTokens.failed,
    metadata: { baseUrl, userId: 104, username: "mock-dave", label: "mock-failed" },
  },
  "other-provider": {
    type: "api",
    key: "mock-token-other",
    metadata: { baseUrl, label: "should-not-appear" },
  },
}
writeFileSync(join(configDir, "plugin-auth.json"), JSON.stringify(auth, null, 2))

let started
let spawnedPid
let failures = 0
function ok(condition, label) {
  if (condition) console.log(`PASS ${label}`)
  else {
    failures++
    console.log(`FAIL ${label}`)
  }
}

ok(!/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']\.\/app\.js["']/i.test(pageHtml), "插件页面主脚本可由 Magpie 内联")
ok(pageApp.includes("metric-reward") && pageApp.includes("checkin.credit.toLocaleString()"), "签到奖励积分会显示在账号卡片")
ok(pageApp.includes("const checkedIn = ['done', 'claimed'].includes(status)") && pageApp.includes("checkedIn || !canCheckin"), "已签到账号按钮改为已签到并禁用")
ok(pageApp.includes("done: ['已签到', 'status-done']"), "已签到状态使用中文标签")
ok(pageApp.includes("card-refresh") && pageApp.includes("refresh(account.id)"), "站点卡片提供单站点刷新按钮")
ok(pageHtml.includes(">全部刷新<") && pageApp.includes("'刷新此站'"), "刷新按钮文案区分全部刷新与单站点刷新")
ok(/\.shell\s*\{[^}]*width:\s*100%[^}]*max-width:\s*1720px/.test(pageStyle), "页面主容器占满宽度(避免内容集中在中间)")
ok(pageHtml.includes('class="content-grid"') && pageHtml.includes('id="activity"') && pageApp.includes("renderActivity()"), "宽屏右侧提供最近动态栏(用操作回执填充空旷区域)")

async function rpc(path, body, headers = {}) {
  const response = await fetch(`${started.baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-newapi-checkin": secret, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let data
  try { data = text ? JSON.parse(text) : undefined } catch { data = text }
  return { status: response.status, data }
}

try {
  started = await startBackendServer({ configDir, pageFile, lockFile, secret })
  ok(started.started === true, "后台启动成功")
  const status = await rpc("/api/status")
  ok(status.status === 200 && status.data.service === "newapi-checkin-backend", "status 返回服务信息")
  const unauthorized = await fetch(`${started.baseUrl}/api/status`)
  ok(unauthorized.status === 401, "无 secret 请求返回 401")

  const snap = await rpc("/api/request", { request: { id: "snap-1", action: "snapshot", at: Date.now() } })
  ok(snap.status === 200 && snap.data.ok === true, "snapshot 回执成功")
  const snapshot = readSnapshotFile(pageFile)
  ok(!!snapshot, "page/data.js 快照可解析")
  ok(snapshot.accounts.length === 4, "只包含 newapi-checkin 账号")
  ok(!snapshot.accounts.some((a) => a.label === "should-not-appear"), "忽略其他 provider")
  const byLabel = Object.fromEntries(snapshot.accounts.map((a) => [a.label, a]))
  ok(byLabel["mock-claimed"].balance === 2.5, "余额数值正确")
  ok(byLabel["mock-done"].checkin.streak === 3, "刷新按签到记录推算连续签到天数")
  ok(byLabel["mock-failed"].balance === null && /未返回余额/.test(byLabel["mock-failed"].error || ""), "余额缺失时返回错误")
  ok(snapshot.receipts.some((r) => r.id === "snap-1" && r.action === "snapshot" && r.ok === true), "快照包含 snapshot 回执")
  const text = JSON.stringify(snapshot)
  ok(!Object.values(fakeTokens).some((token) => text.includes(token)), "快照不含 token 值")
  ok(!/"userId"/.test(text) && !/"token"/.test(text) && !/"authorization"/.test(text) && !/"cookie"/.test(text), "快照不含敏感字段名")
  const vmContext = vm.createContext({})
  vm.runInContext(readFileSync(pageFile, "utf8"), vmContext)
  ok(vmContext.NEWAPI_CHECKIN?.revision === snapshot.revision, "data.js 可在经典脚本环境执行")

  const claimedId = byLabel["mock-claimed"].id
  const captchaId = byLabel["mock-captcha"].id
  const doneId = byLabel["mock-done"].id
  const failedId = byLabel["mock-failed"].id

  const checkOne = await rpc("/api/request", { request: { id: "check-claimed-1", action: "checkin", accountId: claimedId, at: Date.now() } })
  ok(checkOne.status === 200 && checkOne.data.ok === true, "单账号签到回执成功")
  ok(checkOne.data.results?.[0]?.status === "claimed" && checkOne.data.results[0].credit === 100000 && checkOne.data.results[0].streak === 7, "claimed 字段正确")
  ok(checkOne.data.results?.[0]?.message === "签到成功", "英文 Check-in successful 回执显示为中文")
  ok(calls.checkin[fakeTokens.claimed] === 1, "claimed 只请求一次")
  const afterCheck = readSnapshotFile(pageFile)
  ok(afterCheck.accounts.find((a) => a.id === claimedId).checkin.status === "claimed" && afterCheck.accounts.find((a) => a.id === claimedId).checkin.message === "签到成功", "快照同步签到状态且成功文案为中文")
  ok(afterCheck.accounts.find((a) => a.id === claimedId).checkin.credit === 100000 && afterCheck.accounts.find((a) => a.id === claimedId).checkin.streak === 7, "快照保留签到奖励和连续天数")
  ok(afterCheck.accounts.find((a) => a.id === claimedId).balance === 2.7 && calls.self[fakeTokens.claimed] >= 2, "签到后重新读取并更新余额")

  const dup = await rpc("/api/request", { request: { id: "check-claimed-1", action: "checkin", accountId: claimedId, at: Date.now() + 1000 } })
  ok(dup.status === 200 && dup.data.id === "check-claimed-1" && dup.data.finishedAt === checkOne.data.finishedAt, "重复 id 返回原回执")
  ok(calls.checkin[fakeTokens.claimed] === 1, "重复 id 不重复执行")

  const checkAll = await rpc("/api/request", { request: { id: "check-all-1", action: "checkin", all: true, at: Date.now() } })
  ok(checkAll.status === 200 && checkAll.data.ok === true && checkAll.data.results?.length === 4, "全部签到返回 4 个结果")
  const statuses = checkAll.data.results.map((item) => item.status)
  ok(statuses.join(",") === "claimed,captcha,done,failed", `全部签到状态正确 (${statuses.join(",")})`)
  const postsBeforeManual = calls.checkin[fakeTokens.captcha]
  const balanceBeforeManual = readSnapshotFile(pageFile).accounts.find((a) => a.id === captchaId).balance
  const mockManual = await fetch(`${baseUrl}/__mock/manual-checkin`, { method: "POST", headers: { authorization: `Bearer ${fakeTokens.captcha}` } })
  ok(mockManual.status === 200, "模拟站点网页手动签到成功")
  const afterManualRefresh = await rpc("/api/request", { request: { id: "snap-manual-1", action: "snapshot", at: Date.now() } })
  const manualAccount = readSnapshotFile(pageFile).accounts.find((a) => a.id === captchaId)
  ok(afterManualRefresh.status === 200 && manualAccount.checkin.status === "done" && manualAccount.checkin.message === "今天已在站点签到", "刷新只读查询同步网页手动签到状态")
  ok(manualAccount.checkin.streak === 2, "手动签到后刷新显示连续签到天数")
  ok(manualAccount.balance > balanceBeforeManual && calls.checkin[fakeTokens.captcha] === postsBeforeManual, "手动签到后刷新同时更新余额且不重复 POST 领取")
  ok(checkAll.data.results.find((item) => item.status === "done")?.message === "今天已经签到过了", "已签到回执文案使用中文")
  ok(checkAll.data.results[0].accountId === claimedId && checkAll.data.results[1].accountId === captchaId && checkAll.data.results[2].accountId === doneId && checkAll.data.results[3].accountId === failedId, "全部签到顺序与配置一致")
  ok(calls.checkin[fakeTokens.claimed] === 2 && calls.checkin[fakeTokens.captcha] === 1 && calls.checkin[fakeTokens.done] === 1 && calls.checkin[fakeTokens.failed] === 1, "全部签到每个账号请求一次")

  const beforeSingle = { status: calls.status, statusByToken: { ...calls.statusByToken }, self: { ...calls.self } }
  await fetch(`${baseUrl}/__mock/manual-checkin`, { method: "POST", headers: { authorization: `Bearer ${fakeTokens.failed}` } })
  const singleRefresh = await rpc("/api/request", { request: { id: "snap-failed-1", action: "snapshot", accountId: failedId, at: Date.now() } })
  const afterSingle = readSnapshotFile(pageFile)
  ok(singleRefresh.status === 200 && singleRefresh.data.ok === true && singleRefresh.data.accountId === failedId, "单站点刷新回执成功")
  ok(afterSingle.accounts.find((a) => a.id === failedId).checkin.status === "done", "单站点刷新同步该站点签到状态")
  ok((calls.self[fakeTokens.failed] || 0) === (beforeSingle.self[fakeTokens.failed] || 0) + 1 && (calls.self[fakeTokens.claimed] || 0) === (beforeSingle.self[fakeTokens.claimed] || 0) && (calls.self[fakeTokens.captcha] || 0) === (beforeSingle.self[fakeTokens.captcha] || 0) && (calls.self[fakeTokens.done] || 0) === (beforeSingle.self[fakeTokens.done] || 0), "单站点刷新只读取该站点余额")
  const touchedOtherStatus = [fakeTokens.claimed, fakeTokens.captcha, fakeTokens.done].some((token) => (calls.statusByToken[token] || 0) !== (beforeSingle.statusByToken[token] || 0))
  const failedStatusDelta = (calls.statusByToken[fakeTokens.failed] || 0) - (beforeSingle.statusByToken[fakeTokens.failed] || 0)
  // 当月一次查询；今天恰为 1 号且需要回查上月记录判断连续天数时多一次，日期与跨月不影响本断言。
  ok(!touchedOtherStatus && failedStatusDelta >= 1 && failedStatusDelta <= 2, "单站点刷新只查询该站点签到状态")
  const singleUnknown = await rpc("/api/request", { request: { id: "snap-unknown-1", action: "snapshot", accountId: "unknown-id", at: Date.now() } })
  ok(singleUnknown.status === 200 && singleUnknown.data.ok === false && singleUnknown.data.error === "未知账号", "单站点刷新未知账号返回错误")

  const concurrentid = randomUUID()
  const [c1, c2] = await Promise.all([
    rpc("/api/request", { request: { id: concurrentid, action: "checkin", accountId: captchaId, at: Date.now() } }),
    rpc("/api/request", { request: { id: concurrentid, action: "checkin", accountId: captchaId, at: Date.now() } }),
  ])
  ok(c1.status === 200 && c2.status === 200 && c1.data.finishedAt === c2.data.finishedAt, "并发重复 id 返回同一回执")
  ok(calls.checkin[fakeTokens.captcha] === 2, "并发重复 id 只执行一次")

  const unknown = await rpc("/api/request", { request: { id: "check-unknown-1", action: "checkin", accountId: "unknown-id", at: Date.now() } })
  ok(unknown.status === 200 && unknown.data.ok === false && unknown.data.error === "未知账号", "未知账号返回错误")

  const missing = await rpc("/api/request", { request: { id: "check-missing-1", action: "checkin", at: Date.now() } })
  ok(missing.status === 200 && missing.data.ok === false && /accountId|all=true/.test(missing.data.error || ""), "缺少 accountId/all 返回错误")

  const expired = await rpc("/api/request", { request: { id: "expired-1", action: "snapshot", at: Date.now() - REQUEST_TTL_MS - 1000 } })
  ok(expired.status === 400 && expired.data.code === "request_expired", "过期请求被拒绝")

  const badAction = await rpc("/api/request", { request: { id: "bad-1", action: "delete", at: Date.now() } })
  ok(badAction.status === 400, "非法 action 被拒绝")

  const open = await rpc("/api/request", { request: { id: "open-1", action: "openSite", accountId: claimedId, at: Date.now() } })
  ok(open.status === 200 && open.data.ok === true && open.data.baseUrl === baseUrl, "openSite 返回规范化 baseUrl")
  const openUnknown = await rpc("/api/request", { request: { id: "open-unknown-1", action: "openSite", accountId: "unknown-id", at: Date.now() } })
  ok(openUnknown.status === 200 && openUnknown.data.ok === false, "openSite 未知账号返回错误")

  const target = await rpc("/api/page-target", { pageFile: pageFile2 })
  ok(target.status === 200 && target.data.ok === true, "page-target 设置成功")
  ok(!!readSnapshotFile(pageFile2), "新 pageFile 写入成功")

  await started.stop()
  started = await startBackendServer({ configDir, pageFile, lockFile, secret })
  ok(started.started === true, "后台重启成功")
  await new Promise((resolve) => setTimeout(resolve, 80))
  const restartedSnap = readSnapshotFile(pageFile)
  ok(restartedSnap?.accounts.find((a) => a.id === claimedId)?.checkin?.status === "claimed", "重启后从 data.js 恢复签到状态")
  const replay = await rpc("/api/request", { request: { id: "check-claimed-1", action: "checkin", accountId: claimedId, at: Date.now() } })
  ok(replay.status === 200 && replay.data.finishedAt === checkOne.data.finishedAt, "重启后重复 id 仍返回原回执")
  ok(calls.checkin[fakeTokens.claimed] === 2, "重启后重复 id 不重复执行")

  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const claimedEntry = started.backend.state.accounts.get(claimedId)
  const doneEntry = started.backend.state.accounts.get(doneId)
  claimedEntry.checkin = { status: "claimed", message: "Check-in successful", credit: 100000, streak: 7, lastAttemptAt: yesterday }
  doneEntry.checkin = { status: "done", message: "今天已经签到过了", lastAttemptAt: yesterday }
  started.backend.publish()
  ok(readSnapshotFile(pageFile).accounts.find((a) => a.id === claimedId).checkin.message === "签到成功", "已存英文 Check-in successful 在快照中显示为中文")
  const balanceBeforeStale = readSnapshotFile(pageFile).accounts.find((a) => a.id === claimedId).balance
  const staleRefresh = await rpc("/api/request", { request: { id: "snap-stale-1", action: "snapshot", at: Date.now() } })
  const refreshed = readSnapshotFile(pageFile)
  ok(staleRefresh.status === 200 && staleRefresh.data.ok === true, "刷新快照回执成功")
  ok(refreshed.accounts.find((a) => a.id === claimedId).checkin.status === "idle", "跨天残留 claimed 在刷新后清除")
  ok(refreshed.accounts.find((a) => a.id === doneId).checkin.status === "idle", "跨天残留 done 在刷新后清除")
  ok(!refreshed.accounts.find((a) => a.id === claimedId).checkin.credit && refreshed.accounts.find((a) => a.id === claimedId).balance === balanceBeforeStale, "清除残留状态时保留余额")

  await started.stop()
  await new Promise((resolve) => started.server.close(resolve))

  const emptyConfig = join(root, "empty-config")
  const spawnedPage = join(root, "spawned-page", "data.js")
  const spawnedLock = join(root, "spawned-service.json")
  mkdirSync(emptyConfig, { recursive: true })
  writeFileSync(join(emptyConfig, "plugin-auth.json"), "{}")
  const service = await ensureService({ configDir: emptyConfig, pageFile: spawnedPage, lockFile: spawnedLock })
  ok(!!service?.port && !!service?.secret, "独立后台启动成功")
  spawnedPid = JSON.parse(readFileSync(spawnedLock, "utf8")).pid
  ok(Number.isInteger(spawnedPid) && spawnedPid > 0, "独立后台锁包含 pid")
  const spawnSnap = await forwardRequest(service, { id: "spawn-snap-1", action: "snapshot", at: Date.now() })
  ok(spawnSnap?.ok === true, "通过独立后台完成 snapshot 请求")
  const spawnedData = readSnapshotFile(spawnedPage)
  ok(Array.isArray(spawnedData?.accounts) && spawnedData.receipts.some((r) => r.id === "spawn-snap-1"), "独立后台写入 page/data.js")
  const again = await ensureService({ configDir: emptyConfig, pageFile: spawnedPage, lockFile: spawnedLock })
  ok(again.port === service.port, "重复 ensureService 附着同一后台")

  // 连续签到天数推算：固定日期验证站点已标记今天签到但记录尚未落盘时今天也计入，以及跨月回查上月记录。
  async function probeStreak(nowMs, recordsByMonth) {
    const nowDate = new Date(nowMs)
    const todayMonth = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}`
    const streakServer = createServer((req, res) => {
      const month = new URL(req.url, "http://mock").searchParams.get("month") || todayMonth
      const records = (recordsByMonth[month] || []).map((date) => ({ checkin_date: date }))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ success: true, data: { stats: { checked_in_today: true, records } } }))
    })
    await new Promise((resolve) => streakServer.listen(0, "127.0.0.1", resolve))
    try {
      const account = { id: "streak-probe", baseUrl: `http://127.0.0.1:${streakServer.address().port}`, token: "mock-token-probe", userId: "1001" }
      return await fetchCheckinStatus(account, { timeoutMs: 3000, now: nowMs })
    } finally {
      await new Promise((resolve) => streakServer.close(resolve))
    }
  }
  const midMonthStreak = await probeStreak(new Date(2027, 0, 15, 12, 0, 0).getTime(), { "2027-01": ["2027-01-14", "2027-01-13"] })
  ok(midMonthStreak?.checkedIn === true && midMonthStreak.streak === 3, "今天记录未落盘时连续签到天数仍计入今天")
  const rolloverStreak = await probeStreak(new Date(2027, 0, 1, 12, 0, 0).getTime(), { "2026-12": ["2026-12-31", "2026-12-30"] })
  ok(rolloverStreak?.checkedIn === true && rolloverStreak.streak === 3, "跨月连续签到天数回查上月记录")

  await new Promise((resolve) => fake.close(resolve))
} catch (error) {
  failures++
  console.log(`FAIL 未捕获异常: ${error?.stack || error}`)
  try { await started?.stop() } catch {}
  try { await new Promise((resolve) => fake.close(resolve)) } catch {}
} finally {
  if (spawnedPid) {
    try { process.kill(spawnedPid) } catch {}
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}

console.log(failures === 0 ? "ALL PASS" : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
