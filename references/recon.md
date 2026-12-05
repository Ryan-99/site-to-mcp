# 摸清登录和接口

目标：回答 SKILL.md 第二步的七个问题，答案填进 `lib/config.mjs`。全程只读——看请求、看返回，不在站点上提交任何东西。

## 1. 要不要登录

不登录就能看到要的内容：`noLogin: true`（初始化时加 `--no-login`），下面 2、3 跳过。

## 2. 怎么登录

在浏览器里自己登录一遍，看地址栏和网络请求，对号入座：

| 你看到的 | 登录方式 | 站点设定怎么填 |
|---|---|---|
| 输完账号密码，发了一个 POST 请求，返回 JSON 或让浏览器存下登录凭据 | 账号密码接口 | `passwordLogin`。账号密码由用户运行 `node cli.mjs login` 输入 |
| 输完账号密码，跳到另一个域名的门户（零信任、统一认证、CAS、OAuth），再跳回来 | 统一身份门户、单点登录 | `portal: 'https://门户的域名[:端口]'`，靠浏览器代登录 |
| 本机装着客户端（零信任、企业微信、钉钉），打开站点就自动进去了 | 同上，门户和本机客户端换票 | 同上 |
| 扫码、短信验证码、动态口令 | 必须人亲自登录 | 不填。用弹窗登录：`<前缀>_login(mode="manual")` |
| 登录信息放在浏览器本地存储里，请求头带 `Authorization: Bearer …` | 本地存储里的登录信息 | `storageAuth: { keys: ['token'], headers: items => ({ Authorization: \`Bearer ${items.token}\` }) }` |
| 登录是网页表单，没有接口，之后靠凭据维持 | 传统表单站点 | 靠浏览器代登录或手动登录；探活挑一个登录后才能看的页面 |

几种可以叠加。有账号密码接口就填上（会话过期后能全自动重新登录）；前面有门户的，`portal` 也填上。

`passwordLogin` 的写法（请求体里的 `'USER'`、`'PASS'` 是占位，会被换成用户输入的账号密码）：

```js
passwordLogin: { path: '/api/login', method: 'POST', json: { username: 'USER', password: 'PASS' }, ok: j => j.code === 0 },
// 表单形式的接口：form: { user: 'USER', pass: 'PASS' }
```

## 3. 探活请求

探活是判断「还登录着吗」用的那一个请求。条件：轻量、只读、**没登录时一定露馅**。底座靠下面三种露馅方式识别，满足其一即可：

- 被弹到登录页（最终地址匹配 `loginUrl`）或门户（`portal` 的域名）；
- 返回 `authStatus` 里的状态码（默认 401、403）；
- 接口返回的信封里，`code` 不是成功码、且 `message` 含 `authMessage` 里的字（「未登录」「登录已过期」一类）。

挑法：先 `node cli.mjs logout`，再 `node cli.mjs get <路径> --no-relogin` 看没登录时它原样返回什么；`node cli.mjs login` 后用同一条命令再看一次，两者必须分得清。「当前用户信息」一类的接口（`/api/me`、`/api/userinfo`）通常最合适。探活是 POST 或要带参数的：

```js
probe: { path: '/api/tree', method: 'POST', form: { node: 'root' } },
```

常规三种露馅方式都判不了的站点，自己写判定，参数是 `{ status, url, text, json }`：

```js
probe: { path: '/api/me', loggedIn: r => !!r.json?.user },
```

`node tools/login-diagnose.mjs` 会把「没登录 / 带着保存的登录态」两种情况下的探活返回并排打出来，对照着看最直接。

**关于 403**：默认把 401、403 都当登录失效。站点也用 403 说别的（没权限、防伪令牌不对）时不影响：返回里是一句不像登录问题的话（「没有权限」「防伪令牌无效」），底座按站点的拒绝原话报，不去重登。碰到站点用 403 加一句含糊的话（比如只有「Forbidden」）表示没权限的，把 403 从 `authStatus` 里拿掉，只留 401。

## 4. 接口信封

很多站点的接口把数据包在一层里：`{ "code": 0, "message": "ok", "data": … }`。

- 成功码不是 0：`okCodes: [200]`、`okCodes: [0, 1]`（几个成功码就列几个）。
- 判定不合常规（比如用 `success: true`、`status` 字段）：`envelope: j => (j.ok === false ? 'error' : 'ok')`，返回 `ok`、`auth`、`error`、`none` 之一。
- 没有信封、直接给数据或数组：不用填。

底座的 `apiAuth()` 会自动解包，拿到的是 `data`；没登录会自动重登一次；站点拒绝时把 `message` 原话报出来。

## 5. 找接口

按省事程度排：

1. **站点有接口文档**（Swagger、OpenAPI、`/swagger-ui`、`/v3/api-docs`）：直接读。方法、路径、参数、返回都有。
2. **用探针看页面真实发出的请求**：`node tools/probe.mjs <页面路径>`。带上已保存的登录态打开页面，列出每个数据请求的方法、地址、提交的内容和返回结构。要点一下才出来的（搜索、翻页、提交表单）加 `PROBE_CLICK="<元素选择器>"`；只看某个接口加 `PROBE_HOST=api`；看完整请求体加 `PROBE_FULL=1`。**会改数据的请求（POST、PUT、DELETE 等）前面带 ✎**，它们的地址就是要登记进 `writes` 的那个。
3. **页面源码**：`node cli.mjs get <页面> --around=关键词` 看某段原文，`--html` 看整页。单页应用的接口地址常写在脚本文件里，搜 `/api/`、`fetch(`、`axios`。
4. **服务端直出的页面没有接口**：不用找。`<前缀>_get` 取文字、`<前缀>_links` 列链接和附件；要提交表单，用 `formFields()` 取出表单里站点塞的隐藏字段（见 `lib/site.mjs` 例五）。

把每个接口的方法、路径、参数、返回记下来，写工具时用。查询接口用 POST 的（很多站点的搜索就是），确认它只查不写后把路径登记进 `postPaths`，`<前缀>_get` 才会对它发 POST。

## 6. 写接口的三个要素

每个会改数据的接口，除方法、路径、请求体外还要摸清：

- **防伪令牌**：先发一个不带令牌的请求看它的反应——提示「令牌无效」「CSRF」之类的，就是有。再找令牌从哪来：

  | 令牌在哪 | 站点设定怎么填 |
  |---|---|
  | 某条凭据里（请求头或表单里带同一串） | `csrf: { from: 'cookie', name: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' }` |
  | 页面的 `<meta name="csrf-token" content="…">` | `csrf: { from: 'meta', page: '/tickets/new', name: 'csrf-token', field: '_csrf' }` |
  | 一个接口下发（探针里能看到页面先请求了一次） | `csrf: { from: 'json', path: '/api/csrf', pick: 'data.token', header: 'X-CSRF-Token' }` |
  | 表单里的隐藏字段 `<input type="hidden" name="_csrf">` | `field: '_csrf'`，或提交时用 `formFields()` 原样带上 |

  `header` 是放进请求头，`field` 是放进请求体，二选一或都要。个别接口不带令牌，登记时写 `csrf: false`。

  同一个站里不同接口的要求可能不一样，常见的一种：接口只要请求头带令牌，网页表单提交却要「请求头和表单体都带」。`csrf` 是全站一份，先按要求最多的那个配（`header` 和 `field` 都写）；站点嫌弃多带的那一处时再拆开：`csrf` 只配接口要的那种，表单提交时用 `formFields()` 把表单页的隐藏字段原样带上。令牌下发接口给的值和表单隐藏字段是不是同一个，用探针对照一次就知道；不是同一个的话，表单提交以表单页的为准。拿不准就各试一次：只带头、只带体、都带，看站点回哪种。
- **成功后返回什么**：新纪录的编号在哪、跳到哪。回读要用。
- **重复提交会怎样**：站点自己防不防重。不防的，工具里要先查重。

摸写接口只看不做：看页面的请求（探针）、看接口文档。不要为了摸清楚而在真实站点上提交。

## 7. 其他常要填的

| 情况 | 站点设定 |
|---|---|
| 系统挂在子路径下（`https://x.com/jira`） | `base: 'https://x.com/jira'`，工具里的路径都相对它写（`/api/x`） |
| 附件、图片在别的域名上 | 把域名加进 `hosts`（含子域自动放行） |
| 接口要求固定的请求头 | `headers: { 'X-Requested-With': 'XMLHttpRequest' }` |
| 连不上，报「校验不了…的证书」 | 单位内部签发的证书。`env: { NODE_USE_SYSTEM_CA: '1' }`（信任这台电脑系统里已装的证书，需要 Node 22.19 或 24.6 以上）；更老的 Node 用 `env: { NODE_EXTRA_CA_CERTS: 'C:/证书/根证书.pem' }`。改完重新登记一次 |
| 服务器要求的时间比默认长 | 单次请求里给 `timeoutMs`（`apiAuth(path, { timeoutMs: 30000 })`） |
| 下载目录想换个地方 | `env: { SITE_DOWNLOAD_DIR: 'D:/下载/某站' }`（默认 `下载/站点名`） |
| 这个站怎么用最顺 | `notes` 里每种工具写一句话，Agent 拉起服务器时能看到 |
| Agent 客户端对单次输出的上限更紧 | `outputBudget: 30000`（字节，默认 46000）；看图的总大小用 `imageBudget` |

## 8. 特殊做法

通用做法套不上时才用，探针里能看出来：

| 你看到的 | 站点设定怎么填 |
|---|---|
| 每个请求都带前端现算的头（时间戳 + 签名、`X-Sign`、`nonce`），不带就被拒 | `sign: ({ method, url, headers, body }) => ({ 'X-Ts': ts, 'X-Sign': … })`，返回要加的请求头。取页面、调接口、写、下载、看图都会带上。签名算法从页面脚本里找（搜 `sign`、`md5`、`hmac`） |
| 登录前先取验证参数或公钥、密码要先加密、登录后拿临时码换令牌 | `customLogin`，写法见 `references/auth.md` 第 5 条路 |
| 老系统用 GET 做删除、审批、退出（地址里带 `delete`、`approve`、`action=…`） | 通用工具默认就不发这类 GET。确认某个地址其实只读（比如只是打开编辑页）后，把路径加进 `getAllow` 放行 |
| 敏感系统，只想让 Agent 读指定的几类页面 | `readPaths: ['/api/tickets', /^\/kb\//]`：填了就只放行这些路径，别的一律不取 |

填完跑 `node tools/lint.mjs`：`postPaths` 里混进了像是会改数据的接口、钩子写成了非函数、探活挑了首页这类问题会被指出来。
