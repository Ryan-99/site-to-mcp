---
name: site-to-mcp
version: 1.1.0
display_name: 网站封装成 MCP
display_name_en: Site to MCP
description_zh: 把常用网站（内网系统、知识库、工单、流程审批、文档站、后台管理、公开网站）封装成本机 MCP 工具，让 Agent 自动登录后查询、读页面、下载附件、看图，并在用户确认后提交、修改、删除、上传。内置通用底座（登录与凭据加密、只读闸门、写操作确认码与留痕、输出预算）、一条命令的质量闸门（静态检查、离线核对、联调）、多客户端注册和安装包打包，附演练站。
description_en: Wrap a frequently used website (intranet systems, knowledge bases, ticketing, approval workflows, docs sites, admin consoles, public sites) into a local MCP server so agents can log in automatically, query, read pages, download attachments and view images, and submit, update, delete or upload only after user confirmation. Ships a reusable base (login with encrypted credentials, read-only guard, confirmation-code gated writes with audit log, output budget), a one-command quality gate (lint, offline checks, client-mode integration test), multi-client registration, installer packaging, and a mock site for practice.
description: 把一个常用网站（内网系统、知识库、工单/流程/文档/后台管理、公开网站）封装成本机 MCP，让 Agent 自动登录后调用它的查询接口、读页面、下载附件、看图，以及提交、修改、删除、上传；也给已有的同类 MCP 加写操作、打包成安装包发给别人装。内置通用底座（登录、请求、输出预算、写操作闸门、验证、注册、打包）、初始化脚本和演练站。触发词：封装 MCP、封成 MCP、做成 MCP、本地 MCP、把某网站或系统给 Agent 用、给 MCP 加提交/写入/上传接口、MCP 安装包、site to mcp。
---

# 把网站封装成本地 MCP

封装一个站 = 起底座 → 摸清登录和接口 → 填站点设定 → 写站点专用工具 → 验证 → 打包。底座（`template/`，平铺存放，文件名里的 `--` 表示子目录，`init.mjs` 起项目时展开成正常的目录结构）已经做好登录、带登录态的请求、输出预算、列链接、下载、看图、写操作闸门和留痕、验证脚本、多客户端注册、打包安装。**你只写两样东西**：`lib/config.mjs` 里的站点设定、`lib/site.mjs` 里的专用工具。

| 手上的活 | 走哪几步 |
|---|---|
| 新封一个网站 | 〇 → 一 → 二 → 三 → 四 → 五 |
| 站点只有读（查、看、下载） | 同上，三只写读的工具 |
| 给已有的底座项目加提交、修改、删除 | 二（只摸写接口）→ 三 → 四 |
| 把封好的发给别人的 Agent 装 | 五 |
| 想先练手，或要验证写操作这条路 | 照 `references/practice.md` 把演练站封一遍，二十分钟左右；用户已经指定了要封的站就直接做 |

每一步核对过了再走下一步。产出一个项目目录，名字用 `<前缀>-mcp`。

## 〇、判断值不值得封，哪些事要先问用户

读 `references/scope.md`。要点：同一类事反复查、读、下、提的站点才值得封；会改动站点数据的接口（提交、修改、删除、上传）封不封、封哪些，先问用户；账号密码不经对话、不写进代码和站点设定（由用户自己在终端运行 `node cli.mjs login` 输入，底座加密保存在本机）；写操作不在真实数据上验证。

## 一、起底座

```
node <本技能目录>/scripts/init.mjs <项目目录> --name <前缀> --title "<显示名>" --base <站点根地址> [--no-login]
```

- `--base` 只写协议和主机（系统挂在子路径下时带上路径），不带参数。
- `--no-login`：公开网站、文档站这类不用登录的。
- 项目目录：用户指定了就用他的；没指定放当前工作区的 `<前缀>-mcp`。
- 前缀是所有工具名的开头（`<前缀>_get`……），只用小写字母、数字、下划线，要短、看得出是这个站（`jira`、`oa`、`kb`）。

要 Node.js 20 或更新版本（低了脚本会直接说明怎么装）。装依赖要联网，一两分钟：按底座自带的 `package-lock.json` 装，版本和底座验证过的一致；默认源装不上时自动换国内镜像再试一次。

## 二、摸清登录和接口

读 `references/recon.md`（怎么找）和 `references/auth.md`（登录的几条路）。做完要能回答下面七个问题，答案填进 `lib/config.mjs`：

1. 要不要登录。
2. 怎么登录：账号密码接口？统一身份门户或单点登录（浏览器代登录）？必须人扫码？
3. 探活请求是哪个：没登录时一定会露馅的那个只读请求。
4. 接口返回的信封长什么样，成功码是几。
5. 要封的接口：方法、路径、参数、返回。查询接口用 POST 的，路径登记进 `postPaths`。
6. 写接口要不要防伪令牌、令牌从哪来。
7. 有没有特殊做法：每个请求要带前端现算的签名（填 `sign`）；登录要先取验证参数、换令牌（填 `customLogin`）；用 GET 做删除、审批的老接口（通用工具默认拦下，确认只读的才登记进 `getAllow`）。

填完先跑 `node tools/lint.mjs`（几秒钟，不联网）：设定里填漏、填错的地方会逐条指出，后面写错哪个工具也会被它查出来。

摸的时候用项目里的命令（都在项目目录运行）：

| 想看什么 | 命令 |
|---|---|
| 没登录时站点原样返回什么（挑探活请求用；先 `node cli.mjs logout`） | `node cli.mjs get <路径> --no-relogin` |
| 一个接口返回的结构 | `node cli.mjs get <路径> [--method POST --json '{"k":1}']` |
| 页面真实发出的请求（会改数据的带 ✎） | `node tools/probe.mjs <页面路径>` |
| 登录通了没有 | `node cli.mjs login`、`node cli.mjs whoami` |
| 登录走不通的原因 | `node tools/login-diagnose.mjs` |

Git Bash 里路径别以 `/` 开头（它会把参数当成本机路径改掉），写成 `api/list`。

登录通了再往下：`node tools/selfcheck.mjs` 的「登录」「取数」两项要 ✓。

## 三、写站点专用工具

读 `references/tools.md`。通用工具（`_get`、`_links`、`_download`、`_image`）已经能取页面和接口、列链接、下附件、看图。专用工具只写两类：

- **高频的读**：用户会反复问的场景，一个场景一个工具，把结果整理成 Agent 直接能用的样子（只挑有用的字段，每条带下一步怎么调）。
- **写**：提交、修改、删除、上传。守 `references/writes.md` 的规矩：接口先登记进 `writes`；工具先过 `ctx.confirmWrite`（客户端能弹窗就弹窗请用户点同意，不能就在预览里给一个确认码，用户同意后带码再调才提交——底座强制，绕不过去）；提交前查重、提交后回读；撤不回的登记时标 `irreversible: true`。

照 `lib/site.mjs` 里注释着的五个例子写（搜索、新建、上传、删除、传统表单提交），写完不用动 `server.mjs`。每加一个专用工具，在 `tools/mcp-check.mjs` 顶部的清单里补一条调用（漏了 lint 和联调都会报）。

## 四、验证

读 `references/verify.md`。

1. `node tools/verify.mjs`：质量闸门，一条命令依次跑静态检查（设定和工具写得对不对）→ 离线核对（底座的登录、请求、写闸门、注册器有没有被改坏）→ 联调（用和 Agent 客户端一样的方式把工具都调一遍：工具和参数都有说明、每个专用工具都有用例、该拒绝的真的拒绝）。一层没过就停，并说明怎么改。全过才往下。
2. 写工具只在演练站或专门的测试账号上跑 `node tools/verify.mjs --write`：每个写工具会被调三次——不带确认码必须只给预览、带 `confirm=true` 必须仍不提交、带上确认码才提交；还会模拟用户在弹窗里点拒绝，确认什么都没提交。在真实站点上验证真提交，先问用户。
3. 照用户会用的方式，在 Agent 会话里实际用一遍（冷启动的第一次调用、登录过期后再调用、搜一个不存在的词）。交付前对照验收清单。

## 五、打包分发

读 `references/ship.md`。`node tools/build-package.mjs` 打出 `~/Downloads/<前缀>-mcp-<版本>.zip`：程序连依赖、安装脚本、给 Agent 的安装说明，不含登录凭据；打包前自动跑静态检查，并查占位符、本机路径、写死的密码，有问题不打包。把压缩包发给对方，让他对他的 Agent 说「把这个压缩包里的工具装上」。

发之前在假的主目录里走一遍安装（命令见 `references/ship.md`），确认没问题再发。**凡是带「测试目录」参数的命令，先预演一遍、确认它认出了测试目录**，不让验证动作碰到这台电脑真实的客户端配置。

## 随手查

登录、信封、防伪令牌、跳转、输出被截断、注册了不生效……现象 → 原因 → 处理，在 `references/pitfalls.md`。项目目录里的 `README.md` 是给维护这个项目的人看的，可以转给用户。
