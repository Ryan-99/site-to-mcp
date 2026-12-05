# 打包与分发

## 打包

在项目目录运行 `node tools/build-package.mjs`，打出 `~/Downloads/<前缀>-mcp-<版本>.zip`。每次发包前把 `package.json` 里的 `version` 加一位。

包里是：程序连依赖（对方不用联网装依赖）、安装脚本 `install.mjs`、给 Agent 看的《安装说明.md》、程序目录里的 `README.md`。没有登录凭据、下载目录、操作记录。

打包前自动检查，查到就不打，列出来先改：

| 查什么 | 改法 |
|---|---|
| 没替换的占位符（`__PREFIX__` 等） | 用初始化脚本新建的项目不会有；有就是手工拷了模板没改 |
| 本机的个人路径（`C:\Users\某人`、`/home/某人`） | 换成 `os.homedir()` 或环境变量 |
| 写死的密码、令牌 | 账号密码走 `node cli.mjs login`；令牌从站点现取 |
| 还没装依赖 | `npm install` |

给外部（公司之外）的包再加一句提醒：项目里的 `base`、`hosts`、`notes` 会带着站点地址，确认它可以外发。

## 发之前自己先验一遍

在假的主目录里走完整安装，不碰这台电脑真实的客户端配置：

```
解压 zip 到一处空目录，进去：
node install.mjs --home <空目录> --dir <空目录>\app --dry-run     先看它会做什么
node install.mjs --home <空目录> --dir <空目录>\app               完整安装（登记、自检）
node install.mjs --uninstall --home <空目录> --dir <空目录>\app   收尾
```

装的时候输出里要有一行「测试模式：把 … 当作用户主目录，这台电脑真实的客户端配置不会被动」。没有这一行就停下：说明测试目录的参数没被认出来，继续跑会登记进真实配置。

## 发给对方

把压缩包发过去，让他对他的 Agent 说一句：

> 把这个压缩包里的工具装上。

Agent 会照包里的《安装说明》做：解压到空目录 → 确认有 Node.js 20 以上 → 预演 → `node install.mjs` → 看自检结果 → 告诉他装在哪、怎么用。安装脚本会把工具装到 `%LOCALAPPDATA%\<前缀>-mcp`，登记进电脑上已装的 Agent 客户端（ZCode、Claude Code、Cursor、Codex、Windsurf、VS Code、Gemini CLI、通用 `.agents/mcp.json`），每家写之前自动备份原配置。

装完第一次用：

- 浏览器代登录的站点（门户、单点登录）：什么都不用做。
- 账号密码登录的站点：在安装目录运行 `node cli.mjs login`，输入一次账号密码。自检会提示这一步。
- 必须扫码的站点：对 Agent 说「弹窗登录」，自己登一次。

重装或升级：把新包发过去再说一遍同样的话，登录凭据会保留。卸载：`node install.mjs --uninstall`，保留登录凭据和操作记录。

## 配套技能

有些站光有工具还不够，Agent 要知道「这个站怎么查最顺、哪类问题该走哪条路」。把这类经验写成一个技能（放到 `~/.agents/skills/<名字>/`），打包时带上：

```
node tools/build-package.mjs --skill ~/.agents/skills/<名字>
```

安装时会一起放进对方的 `~/.agents/skills`，卸载时一起删。

## 登记进自己电脑上的 Agent 客户端（不分发时用）

`node tools/register.mjs --install`。先握手自检，没过不写任何配置；然后按各家客户端的要求写，写完回读核对。

| 想怎么做 | 写法 |
|---|---|
| 只登记几家 | `--client zcode,cursor` |
| 只看现状、不写 | `node tools/register.mjs`（体检矩阵：没装、没登记、🟢 正常、🟡 有隐患并说明） |
| 移除 | `--remove` |

服务器要用到的环境变量（指定的浏览器路径、下载目录）写进站点设定的 `env`，登记时会一起写进客户端配置——Agent 客户端拉起服务器时只带很少几个默认环境变量，别处设的到不了服务器。
