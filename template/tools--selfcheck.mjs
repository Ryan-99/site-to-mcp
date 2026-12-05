#!/usr/bin/env node
// 自检：逐项检查这台电脑上这个工具能不能用，最后给结论和下一步。
// 用法：node tools/selfcheck.mjs            全查（会登录站点）
//       node tools/selfcheck.mjs --no-login 只查环境，不登录
// 有任何一项不通时退出码为 1。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SITE } from '../lib/config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const noLogin = argv.includes('--no-login');

const rows = [];
let bad = 0;
const ok = (name, detail) => rows.push(`✓ ${name}：${detail}`);
const warn = (name, detail) => rows.push(`⚠ ${name}：${detail}`);
const fail = (name, detail, how) => {
  bad++;
  rows.push(`✗ ${name}：${detail}${how ? `\n    怎么办：${how}` : ''}`);
};
const timed = async (name, fn, how) => {
  const t = Date.now();
  try {
    ok(name, `${await fn()}（${((Date.now() - t) / 1000).toFixed(1)} 秒）`);
  } catch (e) {
    fail(name, String(e?.message ?? e).split('\n')[0].slice(0, 220), how);
  }
};

console.log(`${SITE.name} 工具自检  ${root}\n`);
// 1. 运行环境
const [major] = process.versions.node.split('.').map(Number);
if (major >= 20) ok('运行环境', `Node.js ${process.versions.node}`);
else fail('运行环境', `Node.js ${process.versions.node} 太旧`, '装 Node.js 20 或更新的长期支持版（https://nodejs.org/），装完可能要注销重登一次电脑');

// 2. 程序文件：每个脚本都能通过语法检查，lib 里每个模块都装载得起来（引用了不存在的导出，语法检查发现不了）
{
  const scripts = ['server.mjs', 'cli.mjs', ...fs.readdirSync(path.join(root, 'lib')).map(f => `lib/${f}`), ...fs.readdirSync(path.join(root, 'tools')).map(f => `tools/${f}`)].filter(f => f.endsWith('.mjs'));
  const broken = [];
  for (const s of scripts) {
    const r = spawnSync(process.execPath, ['--check', path.join(root, s)], { encoding: 'utf8' });
    if (r.status !== 0) broken.push(`${s}：${(r.stderr || '').split('\n').find(l => /Error/.test(l))?.trim().slice(0, 160)}`);
  }
  for (const f of fs.readdirSync(path.join(root, 'lib')).filter(f => f.endsWith('.mjs'))) {
    try {
      await import(`../lib/${f}`);
    } catch (e) {
      broken.push(`lib/${f} 装载不起来：${String(e?.message ?? e).split('\n')[0].slice(0, 160)}`);
    }
  }
  if (!broken.length) ok('程序文件', `${scripts.length} 个脚本完好`);
  else fail('程序文件', [...new Set(broken)].join('；'), '重新安装，或把最近改过的那个文件改回去');
}

// 3. 依赖组件
await timed(
  '依赖组件',
  async () => {
    for (const m of ['@modelcontextprotocol/sdk/server/mcp.js', 'cheerio', 'playwright-core', 'zod']) await import(m);
    return '全部能加载';
  },
  '在安装目录运行 npm install，或重新运行安装程序'
);

// 3b. 凭据怎么保存（加密）
if (!SITE.noLogin) {
  try {
    const { secretStatus, entryName } = await import('../lib/secret.mjs');
    const { MCP_HOME } = await import('../lib/config.mjs');
    const st = secretStatus(entryName(`${SITE.prefix}-mcp`, 'selfcheck', MCP_HOME));
    if (st.ok) ok('凭据保存', `加密保存：${st.note}`);
    else warn('凭据保存', `${st.note}。Linux 上装 libsecret-tools（secret-tool）后就会加密`);
  } catch (e) {
    warn('凭据保存', `没查成：${String(e?.message ?? e).slice(0, 120)}`);
  }
}

// 3c. 站点设定和专用工具的静态检查
{
  const r = spawnSync(process.execPath, [path.join(root, 'tools', 'lint.mjs')], { encoding: 'utf8' });
  const errs = (r.stdout.match(/^✗ /gm) ?? []).length;
  const warns = (r.stdout.match(/^⚠ /gm) ?? []).length;
  if (r.status !== 0) fail('站点设定', `静态检查有 ${errs} 处要改`, '运行 node tools/lint.mjs 看具体哪几处');
  else if (warns) warn('站点设定', `静态检查通过，有 ${warns} 处建议看看（node tools/lint.mjs）`);
  else ok('站点设定', '静态检查通过');
}

// 4. 浏览器（自动登录要用；按顺序自动找：环境变量指定的 → 自带的内核 → 电脑上的 Edge → 电脑上的 Chrome）
await timed(
  '浏览器',
  async () => {
    const { detectBrowser } = await import('../lib/browser.mjs');
    return `用${await detectBrowser()}`;
  },
  '装一个 Microsoft Edge 或 Chrome；或者用环境变量 MCP_CHROMIUM_PATH 指定浏览器程序'
);

// 5. 工具连接：以客户端的方式拉起服务器（环境变量也只给客户端默认带的那几个），握手并列出工具
await timed(
  '工具连接',
  async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const env = { ...getDefaultEnvironment(), ...Object.fromEntries(Object.entries(SITE.env ?? {}).map(([k, v]) => [k, String(v)])) };
    if (process.env.MCP_HOME) env.MCP_HOME = process.env.MCP_HOME;
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'server.mjs')], env, stderr: 'ignore' });
    const client = new Client({ name: `${SITE.prefix}-selfcheck`, version: '0.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    await client.close();
    if (!tools.length) throw new Error('服务器没有报出任何工具');
    return `握手成功，${tools.length} 个工具`;
  },
  '把这一段输出发给维护者'
);

let loggedIn = false;
if (!noLogin) {
  const { credentials, ensureSession } = await import('../lib/auth.mjs');
  if (SITE.passwordLogin && !credentials()) warn(`账号密码登录`, `站点设定了账号密码登录，但还没有保存账号：运行  node cli.mjs login  输入一次。在那之前只能靠浏览器登录`);
  if (SITE.noLogin) {
    ok(`登录${SITE.name}`, '这个站不用登录');
    loggedIn = true;
  } else
    await timed(
    `登录${SITE.name}`,
    async () => {
      const me = await ensureSession();
      if (!me.loggedIn) throw new Error(me.reason);
      loggedIn = true;
      return '已登录';
    },
    SITE.passwordLogin && !credentials() ? '这个站用账号密码登录：运行  node cli.mjs login  输入一次账号密码' : '在本目录运行 node tools/login-diagnose.mjs，按它的提示处理'
  );
  if (loggedIn) {
    const { fetchPageAuth } = await import('../lib/http.mjs');
    await timed(
      '取数',
      async () => {
        const r = await fetchPageAuth(SITE.probe.path, { method: SITE.probe.method ?? 'GET' });
        const n = (await r.text()).length;
        if (SITE.authStatus.includes(r.status)) throw new Error(`HTTP ${r.status}`);
        return `HTTP ${r.status}，${n} 字`;
      },
      '站点可能在维护，稍后再试；一直不通就运行 node tools/login-diagnose.mjs'
    );
  }
}

console.log(rows.join('\n'));
console.log(bad ? `\n自检没过：${bad} 项不通，按上面每项的「怎么办」处理后再跑一次（node tools/selfcheck.mjs）。` : `\n自检通过。新开一个会话就能用：对 Agent 提到「${SITE.name}」，它会自己调用这些工具。`);
setTimeout(() => process.exit(bad ? 1 : 0), 200);
