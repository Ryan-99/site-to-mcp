<p align="center">
  <strong>把每天要打开的网站，变成 Agent 随口就能用的工具</strong>
</p>

<p align="center">
  自动登录，查询、读页面、下载、看图。<br>
  提交、修改、删除、上传先给你看预览，你同意了才发出去。
</p>

<p align="center">
  <a href="https://github.com/Ryan-99/site-to-mcp/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Ryan-99/site-to-mcp?style=social"></a>
  <a href="https://github.com/Ryan-99/site-to-mcp/network/members"><img alt="GitHub forks" src="https://img.shields.io/github/forks/Ryan-99/site-to-mcp?style=social"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://nodejs.org/"><img alt="Node.js" src="https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white"></a>
  <img alt="version" src="https://img.shields.io/badge/version-1.1.0-black">
  <img alt="transport" src="https://img.shields.io/badge/MCP-stdio-111111">
</p>

<p align="center">
  <a href="#三分钟用起来">三分钟用起来</a> ·
  <a href="#它解决什么">它解决什么</a> ·
  <a href="#和自己写一个-mcp-比">和手写比</a> ·
  <a href="#怎么保证写操作不出事">写操作怎么守住</a> ·
  <a href="#star-history">Star</a>
</p>

<p align="center"><em>English below · <a href="#english">skip to English</a></em></p>

---

对公司 OA、工单、知识库、审批、文档站说一句「查一下我名下没处理的」，Agent 自己登录、自己查、把结果整理好给你。要它改数据时，它先把将要提交的内容摊开，你点头才发出去。

这是一个给 Agent 用的技能，不是又一个要你填配置的框架。你说「把这个站封装成 MCP」，它按仓库里的流程把站点做成你电脑上的工具，并带上登录、只读边界、确认闸门、验证和安装包。

如果它省过你的事，点一下右上角的 **Star**。后面的站点配方和版本说明都记在这个仓库里。

## 三分钟用起来

需要 [Node.js 20+](https://nodejs.org/)（选长期支持版），以及 Microsoft Edge 或 Chrome。

```bash
git clone https://github.com/Ryan-99/site-to-mcp.git
```

把克隆下来的文件夹放进 Agent 的技能目录，和别的技能放一起。常见位置：

| 客户端 | 技能目录 |
|---|---|
| 多家共用 | `~/.agents/skills/site-to-mcp` |
| Claude Code | `~/.claude/skills/site-to-mcp` |
| Codex | `~/.codex/skills/site-to-mcp` |

Windows 上 `~` 是 `%USERPROFILE%`。也可以直接克隆到目标位置：

```bash
git clone https://github.com/Ryan-99/site-to-mcp.git "%USERPROFILE%\.agents\skills\site-to-mcp"
```

新开一个会话，直接说：

```text
把 OA 封装成 MCP，地址是 https://oa.example.com
```

中途只需要你做三件事：在自己的终端里输入一次账号密码（不进对话）、决定要不要封「提交 / 修改 / 删除」、在真实数据上试提交之前点个头。

想先看一遍完整流程，不碰任何真实系统：

```bash
node scripts/mock-site.mjs
```

演练站在 `http://127.0.0.1:4310`，密码是 `demo123`。然后对 Agent 说：「把演练站封装成 MCP，练一遍」。

## 它解决什么

每天重复打开的站，值得封一次。封完之后是这样：

| 你说 | Agent 做 |
|---|---|
| 「查一下本周没处理的工单」 | 调你封好的查询，返回整理过的清单，每条带着下一步怎么读 |
| 「把这个附件下到下载目录」 | 落到约定文件夹，文件名和大小对着 |
| 「看一下这条里的截图」 | 把站内图片取回来给你看 |
| 「提一条：打印机又卡了」 | 先给预览和确认码，你同意后才提交，再回读编号和链接 |
| 「把封好的发给同事」 | 打一个不含登录凭据的安装包，对方对自己的 Agent 说「把这个包装上」 |

能封的站：有接口的、只有网页的、页面靠脚本加载的、挂在子路径下的（`https://x.com/jira`）、附件在另一个域名上的、不用登录的公开站。

登录可以是账号密码接口、统一身份门户 / 单点登录（浏览器走完）、必须人扫码（弹一次窗）。登录要先取验证参数、每个请求要签名的，用站点设定里的钩子补上，不用改底座。

先别封的：没有网页和接口的纯客户端；每一步都要滑块的站；站点明文禁止自动化访问的。

## 和自己写一个 MCP 比

| | 从零写一个站的 MCP | 用这个技能 |
|---|---|---|
| 你要写的 | 登录、请求、分页、错误、注册、打包 | 站点设定 + 这个站专用的工具 |
| 登录过期 | 经常要重做 | 探活，失效就重登，会话加密存在本机 |
| 模型随手发一个删除请求 | 靠提示词拦 | 没登记的写接口发不出去；带「删除 / 审批 / 退出」的 GET 默认不发 |
| 用户还没看内容就提交了 | 常见 | 弹窗或确认码，内容和码绑在一起，改一个字就失效 |
| 装到同事电脑 | 手改各家配置 | 安装包登记进已安装的客户端，不覆盖别人的同名工具 |
| 交付前有没有漏 | 靠手点 | 一条命令：静态检查 → 离线核对 → 按客户端方式联调 |

## 怎么保证写操作不出事

写操作是这个仓库和「让模型自己调 HTTP」之间的差别。

1. **只走登记过的接口。** 方法和路径以站点设定为准，工具改不了。
2. **先预览，你同意了才提交。** 客户端能弹窗，就弹窗请你点同意。不能弹窗，预览末尾有一个 8 位确认码，10 分钟内、只能用一次。`confirm=true` 不算同意。确认码是按「要提交的内容」算的，标题或编号变了，旧码对不上，不会把你没看过的内容发出去。
3. **每次留一条记录。** 做了什么、结果如何。请求发出后网络断了，记成「不确定」，先核对再决定要不要重试，不盲目重发。
4. **凭据加密存在你自己的电脑上。** Windows 用系统加密（只有当前用户解得开），macOS 用钥匙串，Linux 用密钥环。不进代码、文档、对话和安装包。

工具只访问你写进设定的那些主机。站外地址直接拒绝。

```mermaid
flowchart LR
  You[你] --> Agent[Agent]
  Agent --> Skill[site-to-mcp]
  Skill --> Project[生成的本机 MCP]
  Project --> Gate{会改数据?}
  Gate -->|只读| Site[目标网站]
  Gate -->|写入| Ask[预览 / 弹窗 / 确认码]
  Ask -->|你同意| Site
  Ask -->|你没同意| Stop[不发送]
```

## 封好之后长什么样

Agent 拉起的是一个本机 stdio MCP。通用工具一开始就有：登录、取页面或接口、列链接、下载、看图。这个站反复要做的事，写成专用工具，例如「搜工单」「新建工单」。

交付前在项目里跑：

```bash
node tools/verify.mjs
```

它依次做静态检查（设定和工具有没有写漏、写操作有没有绕过确认）、离线核对（当前 87 项，不联网）、以及用和 Agent 一样的方式把工具调一遍。有写工具时，对演练站或测试账号加 `--write`：不带确认码只能看到预览，`confirm=true` 提交不了，带上确认码才真正提交。

自检还会看这台电脑的凭据能不能加密、浏览器在不在、登录通不通。

打好的安装包可以登记进 ZCode、Claude Code、Cursor、Codex、Windsurf、VS Code、Gemini CLI，以及通用的 `.agents/mcp.json`。

## 仓库里有什么

克隆下来的根目录就是技能目录，放进技能文件夹就能用。

| 路径 | 内容 |
|---|---|
| `SKILL.md` | Agent 跟着做的流程 |
| `references/` | 判断值不值得封、摸接口、登录、写工具、写操作、验证、打包、坑、演练 |
| `scripts/init.mjs` | 从底座起一个新项目 |
| `scripts/mock-site.mjs` | 只在本机跑的演练站 |
| `template/` | 通用底座。技能包只允许两级目录，所以这里是平的：`lib--auth.mjs` 在起项目时展开成 `lib/auth.mjs` |
| `技能介绍.md` | 给人看的产品说明和 1.1.0 更新记录 |

## 常见问题

**账号密码会不会被 Agent 看见？**
不会进对话。你在项目目录运行 `node cli.mjs login`，密码不回显，加密写在本机 `auth/` 里。这个目录不进 Git。

**已经有一个只读的封装，能补上提交吗？**
可以。对 Agent 说「给这个 MCP 加上提交报销单」。写接口要先登记，工具要走确认。

**内网站点，同事怎么用？**
你打安装包发给他，让他对自己的 Agent 说「把这个压缩包里的工具装上」。包里没有你的登录凭据，他用自己的账号登。

**为什么不做远程 HTTP / WebSocket？**
服务器带着登录态跑在本机。开成网络服务等于多一个要防的口子。Claude Code 的配置由安装器直接改文件，写入前备份，并且是整份替换写入。

**验证码很多的站呢？**
可以弹窗让人登一次。如果每次调用都要滑块，会话太短，不值得封。

## 参与

欢迎把用的过程记成 Issue，一句话就够，例如「封了一个要门户登录的工单系统，探活接口是 /api/me」。不用写内网地址、账号和接口细节。

也可以直接提 Pull Request：某个登录方式没覆盖到、某条报错看不懂、参考文档和代码对不上。改底座之后跑 `node tools/offline.mjs`（在用 `init.mjs` 生成的项目里）。

讨论和想法用 [Discussions](https://github.com/Ryan-99/site-to-mcp/discussions)，缺陷用 [Issues](https://github.com/Ryan-99/site-to-mcp/issues)。

## Star History

这个图会跟着 Star 长出来。觉得「下次封站不用从头写了」，就给一颗 Star，也把仓库转给还在手写登录态的人。

<a href="https://star-history.com/#Ryan-99/site-to-mcp&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Ryan-99/site-to-mcp&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Ryan-99/site-to-mcp&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Ryan-99/site-to-mcp&type=Date" />
  </picture>
</a>

## English

**site-to-mcp** is an agent skill that wraps a website you already use — an intranet app, knowledge base, ticket system, approval flow, docs site, or admin console — into a local [MCP](https://modelcontextprotocol.io) server.

The agent logs in for you and can query, read, download, and view images. Anything that changes data (create, update, delete, upload) is previewed first. The request is sent only after you accept a confirmation dialog or a one-time code bound to that exact payload. Credentials are encrypted on the machine (Windows DPAPI, macOS Keychain, Linux secret-tool) and never go into the repo, the chat, or the installer zip.

```bash
git clone https://github.com/Ryan-99/site-to-mcp.git ~/.agents/skills/site-to-mcp
```

Open a new chat and say: “Wrap https://example.com as an MCP.” Requires Node.js 20+, and Edge or Chrome for browser login. The server speaks stdio only, on purpose.

MIT licensed. Stars and “I wrapped a ___ system” issues help others find it.

## 许可证

[MIT](LICENSE)。可以自己用、改、发给同事。使用网站时遵守那个站自己的条款。
