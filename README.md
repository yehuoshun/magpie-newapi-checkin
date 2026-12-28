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

安装插件后，在 Magpie 的插件页面打开“New API 签到中心”。页面会通过插件后台服务读取受控账号快照，展示各站点余额、脱敏账号标识、签到状态和最近消息，并提供单站点签到、全部签到、刷新和打开站点操作。页面服务只接受 Magpie sandbox 的 `Origin: null` 请求；访问令牌和 Cookie 不会进入页面响应。

页面首次打开或账号变更后，点击页面右上角“刷新”读取最新账号状态。签到完成后也可以刷新余额；遇到 Cloudflare 状态时，先点击“打开站点完成人工验证”，完成验证后回到签到中心再次点击签到。

## Cloudflare 处理

如果签到请求返回 Cloudflare HTML、`Just a moment...`、`cf-mitigated: challenge` 或 Turnstile 文案，插件会返回：

```text
captcha: 站点被 Cloudflare 拦截，请在网页中完成验证后手动签到
```

插件不会绕过 Cloudflare。站点管理员需要对签到接口做最小范围的 API 放行；普通用户只能在真实浏览器完成验证后手动签到。

## 开发

```bash
npm run check
```

项目只使用 Node.js 内置 API，不依赖额外 npm 包。请勿把真实访问令牌、Cookie 或 `cf_clearance` 写入仓库。

## 许可证

MIT
