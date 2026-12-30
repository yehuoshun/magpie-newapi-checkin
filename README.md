# magpie-newapi-checkin

Magpie provider plugin for New API daily check-in and balance display.

## 功能

- 使用 New API 网页端的访问令牌 / JWT 登录账号
- 读取 `/api/user/self` 显示余额
- 调用 `/api/user/checkin` 自动签到
- 自动尝试 `POST`，接口返回 404/405 时回退 `GET`
- 支持需要 `New-API-User` 的站点
- 支持把 `session=...` 等 Cookie 作为登录凭据
- 检测 Cloudflare Challenge、Turnstile 和 `cf_clearance` 前置验证，返回 `captcha` 状态
- 不绕过 Cloudflare，不使用验证码打码或指纹伪造
- 独立后台服务生成无凭据快照，签到页面在 Magpie 沙箱中通过 `options.set` RPC 与后台通信

## 安装

```bash
magpie plugin add https://github.com/yehuoshun/magpie-newapi-checkin
magpie plugin login newapi-checkin
```

也可以克隆后从本地安装：

```bash
git clone https://github.com/yehuoshun/magpie-newapi-checkin.git
magpie plugin add ./magpie-newapi-checkin
magpie plugin login newapi-checkin
```

## 登录时填写什么

| 字段 | 填写内容 |
| --- | --- |
| 站点地址 | 你的 New API 站点，例如 `https://api.example.com` |
| 访问令牌 | New API 个人设置中生成的访问令牌 / JWT |
| 用户 ID | 站点要求 `New-API-User` 时填写；通常可留空 |
| 账号备注 | 可选；留空时自动使用“站点名/用户名”，例如 `https://api.example.com` 会生成 `example/alice` |

`sk-...` 是模型 API Key，不是本插件登录用的访问令牌。

## 独立签到中心页面

安装插件后，在 Magpie 的插件页面打开“New API 签到中心”。Magpie 的页面沙箱（`CSP connect-src 'none'`）没有网络访问权限，因此页面不再直接请求任何接口：

1. 页面读取插件后台生成的公开快照 `page/data.js`，展示各站点余额、脱敏账号标识、签到状态和最近消息。
2. 用户点击“全部刷新”“签到”“全部签到”、站点卡片上的“刷新此站”或“打开站点”时，页面通过 `magpie.options.set({ request: { id, action, at, accountId?, all? } })` 发起请求，由宿主转发给独立后台服务。
3. 后台服务处理请求后，把回执写入 `page/data.js` 的 `receipts`（保留最近 60 条），并把最新余额与签到状态写入 `accounts`。页面轮询该文件（`data.js?t=...`）获取回执；请求 id 相同只执行一次，重复请求返回原回执，重启后仍可去重。请求超过 10 分钟视为过期。
4. `action` 支持 `snapshot`（刷新快照，传 `accountId` 时只刷新该站点）、`checkin`（传 `accountId` 或 `all: true`）和 `openSite`（返回规范化后的站点地址）。页面一次只发一个请求，等回执或超时，不自动重放未完成的请求。

后台服务是独立进程，不随 Magpie 宿主重启而退出（Windows 下通过 `Win32_Process.Create` 脱离 Job Object，其他平台使用 detached spawn），只监听 `127.0.0.1` 的随机端口，每个请求都必须携带锁文件中的随机密钥。锁文件 `newapi-checkin-service.json` 和日志 `newapi-checkin-service.log` 位于 Magpie 配置目录（默认 `~/.config/magpie`，可用环境变量 `NEWAPI_CHECKIN_CONFIG_DIR` 覆盖）。后台从同目录 `plugin-auth.json` 读取 `newapi-checkin`（含 `newapi-checkin#slot` 多账号）的登录信息；访问令牌和 Cookie 只在后台内存中使用，不会进入快照、回执或页面。

页面首次打开或账号变更后，点击页面右上角“全部刷新”读取最新账号状态与余额；刷新还会通过只读 `GET /api/user/checkin` 查询站点当天是否已签到（不会触发 POST 领取），因此在网站网页手动签到后点击“全部刷新”也会同步为已签到并更新余额。连续签到天数优先取站点直接返回的 `streak`/`continuous_days` 字段；站点只返回签到记录时（New API 原生接口），后台按记录里的 `checkin_date` 向前推算连续打卡天数，必要时带 `month` 参数回查前几个月。只想刷新某一个站点时，点击该站点卡片右上角的“刷新此站”（只查询该站点的余额与签到状态，不请求其他站点，也不会触发签到）。遇到 Cloudflare 状态时，先点击“打开站点完成人工验证”，完成验证后回到签到中心刷新或再次签到。

仓库中的 `page/data.js` 只是空的公开快照模板；运行时真实快照由后台写入，不要把它提交进仓库。

## Cloudflare 处理

如果签到请求返回 Cloudflare HTML、`Just a moment...`、`cf-mitigated: challenge` 或 Turnstile 文案，插件会返回：

```text
captcha: 站点被 Cloudflare 拦截，请在网页中完成验证后手动签到
```

插件不会绕过 Cloudflare。站点管理员需要对签到接口做最小范围的 API 放行；普通用户只能在真实浏览器完成验证后手动签到。

## 发版

发版由 GitHub Actions 自动完成，工作流见 `.github/workflows/release.yml`：

1. 修改 `package.json` 的 `version`（例如 `0.1.1`），提交并推送到 `main`。
2. 推送对应的版本标签：`git tag v0.1.1 && git push origin v0.1.1`。
3. 工作流会校验标签与 `package.json` 版本一致，运行 `npm run check` 和 `npm test`，用 `npm pack` 打包，并在 GitHub Releases 创建同名 Release（附 `magpie-newapi-checkin-<version>.tgz` 和自动生成的更新说明）。
4. 也可以在 GitHub Actions 页面手动运行 `Release` 工作流，按所选分支的 `package.json` 版本创建或更新 Release。

## 开发

```bash
npm run check
npm test
```

`npm run check` 对入口、库和测试脚本做语法检查；`npm test` 用本地 mock 账号启动模拟 New API 服务和独立后台进程，验证快照、签到、去重、过期请求、页面数据文件、后台重启恢复及 `ensureService` 拉起/附着，不需要真实账号或令牌。测试临时目录默认使用工作区根 `tmp/magpie-newapi-checkin/`，可用环境变量 `MAGPIE_SMOKE_TMP_DIR` 覆盖，运行结束后自动清理。

项目只使用 Node.js 内置 API，不依赖额外 npm 包。请勿把真实访问令牌、Cookie 或 `cf_clearance` 写入仓库。

## 许可证

MIT
