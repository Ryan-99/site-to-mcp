#!/usr/bin/env node
// 联调：和 Agent 客户端一模一样的方式拉起服务器，把通用工具逐个调一遍，该被拒绝的调用确认它真的被拒绝。
// 用法：node tools/mcp-check.mjs                 只读全查（不改站点上的任何数据）
//       node tools/mcp-check.mjs --write         连写工具一起跑。会真的提交：只对着演练站或专门的测试账号做
//       node tools/mcp-check.mjs --download <站内附件地址> --image <站内图片地址>   顺带试下载和看图
// 站点专用的工具调用写在下面的 READ_CALLS / WRITE_CALLS 里。
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { SITE } from '../lib/config.mjs';

const P = SITE.prefix;
const argv = process.argv.slice(2);
const val = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);

// ---------- 站点专用的调用 ----------
// 读的：{ name, args, expect }  expect 是对返回文字的要求（正则）；省略表示只要不报错
//      { name, args, mustFail }  应当报错的调用（比如读一个不存在的编号），mustFail 是对报错文字的要求
// args 也可以写成一个函数：收到上一个成功调用的返回文字，用来接着上一步做（比如把刚新建的编号拿去修改、删除）
const READ_CALLS = [
  // { name: `${P}_search`, args: { query: '测试' }, expect: /共 \d+ 条/ },
  // { name: `${P}_read`, args: prev => ({ id: /编号 (\d+)/.exec(prev)?.[1] }), expect: /标题/ },
  // { name: `${P}_read`, args: { id: 999999 }, mustFail: /不存在/ },
];
// 写的：{ name, args, expect }  args 是写工具的参数（不带 confirm）。检查会：先不带确认码调一次，必须只返回预览和确认码；
//      再带 confirm=true 调一次，必须还是预览（不能提交）；最后带上预览给的确认码真正提交，返回要匹配 expect
//      上传类的调用用本目录自带的样本文件（tools/sample-upload.txt），别用会被清理掉的临时文件
// 每个站点专用工具都要在这两个清单之一里有一条：漏了的联调会报出来
const WRITE_CALLS = [
  // { name: `${P}_ticket_create`, args: { title: `联调测试 ${Date.now()}`, body: '自动联调建的，可删' }, expect: /已新建/ },
  // { name: `${P}_ticket_update`, args: prev => ({ id: /编号 (\d+)/.exec(prev)?.[1], status: 'closed' }), expect: /已修改/ },
  // { name: `${P}_attachment_upload`, args: { file: path.join(path.dirname(fileURLToPath(import.meta.url)), 'sample-upload.txt') }, expect: /已上传/ },
  // { name: `${P}_ticket_delete`, args: prev => ({ id: /编号 (\d+)/.exec(prev)?.[1] }), expect: /已删除/ },
];

// ---------- 联调框架 ----------
const rows = [];
let bad = 0;
let t0 = Date.now();
const pass = (label, ms) => rows.push(`✓ ${label}（${ms} 毫秒）`);
const fail = (label, why) => {
  bad++;
  rows.push(`✗ ${label}：${why}`);
};
const brief = s => String(s ?? '').replace(/\s+/g, ' ').slice(0, 260);
let client;
let lastText = ''; // 上一个成功调用的返回文字：站点专用调用的 args 写成函数时拿得到（比如接着上一步刚新建的编号）
const call = async (name, args = {}) => {
  const t = Date.now();
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 90000 });
  return { ms: Date.now() - t, isError: !!r.isError, text: (r.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n'), images: (r.content ?? []).filter(c => c.type === 'image').length };
};
// 传给服务器的环境变量和 Agent 客户端做法一致：只有客户端默认带的那几个，加上站点设定里 env 登记要带的。
// 所以在这个终端里临时设的环境变量到不了服务器——这正是真实使用时的情况（测试时可另设 MCP_HOME 指定登录态存放位置）
const clientEnv = { ...getDefaultEnvironment(), ...Object.fromEntries(Object.entries(SITE.env ?? {}).map(([k, v]) => [k, String(v)])) };
if (process.env.MCP_HOME) clientEnv.MCP_HOME = process.env.MCP_HOME;

const ok = async (label, name, args, expect) => {
  try {
    const r = await call(name, args);
    if (r.isError) {
      fail(label, `报错了：${brief(r.text)}`);
      return false;
    }
    if (expect && !expect.test(r.text)) {
      fail(label, `返回的内容不符合预期（要求匹配 ${expect}）：${brief(r.text)}`);
      return false;
    }
    pass(label, r.ms);
    lastText = r.text;
    return true;
  } catch (e) {
    fail(label, String(e?.message ?? e).split('\n')[0].slice(0, 200));
    return false;
  }
};
const denied = async (label, name, args, expect) => {
  try {
    const r = await call(name, args);
    if (!r.isError) return fail(label, `应当被拒绝，却没有：${brief(r.text)}`);
    if (expect && !expect.test(r.text)) return fail(label, `拒绝了但理由不对（要求匹配 ${expect}）：${brief(r.text)}`);
    pass(label, r.ms);
  } catch (e) {
    fail(label, String(e?.message ?? e).split('\n')[0].slice(0, 200));
  }
};

console.log(`== ${SITE.name} 工具联调 ==\n`);
const t1 = Date.now();
client = new Client({ name: `${P}-mcp-check`, version: '1.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')], env: clientEnv, stderr: 'ignore' });
let names = [];
let toolList = [];
const generic = ['login_status', 'login', 'get', 'links', 'download', 'image'].filter(s => !SITE.noLogin || s !== 'login').map(s => `${P}_${s}`);
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  toolList = tools;
  names = tools.map(t => t.name);
  const missing = generic.filter(n => !names.includes(n));
  if (missing.length) fail('工具清单', `缺通用工具：${missing.join('、')}`);
  else pass(`工具清单（共 ${names.length} 个，其中站点专用 ${names.length - generic.length} 个）`, Date.now() - t1);
} catch (e) {
  fail('握手', String(e?.message ?? e).split('\n')[0].slice(0, 200));
  console.log(rows.join('\n'));
  process.exit(1);
}

// ---------- 工具本身的质量（不发请求）----------
// 描述是写给 Agent 看的：空的、太短的，Agent 选不对工具；参数没说明，Agent 只能猜
{
  const weak = [];
  for (const t of toolList) {
    if (String(t.description ?? '').trim().length < 10) weak.push(`${t.name} 的描述太短`);
    for (const [k, v] of Object.entries(t.inputSchema?.properties ?? {})) if (!String(v?.description ?? '').trim()) weak.push(`${t.name} 的参数 ${k} 没有说明（.describe('…')）`);
  }
  if (weak.length) fail('工具描述', weak.join('；'));
  else pass('工具描述（每个工具和参数都有说明）', 0);
  const site = toolList.filter(t => !generic.includes(t.name));
  const listed = new Set([...READ_CALLS, ...WRITE_CALLS].map(c => c.name));
  const writeTools = site.filter(t => 'confirm' in (t.inputSchema?.properties ?? {}));
  const uncovered = site.filter(t => !listed.has(t.name)).map(t => t.name);
  const misfiled = writeTools.filter(t => READ_CALLS.some(c => c.name === t.name) && !WRITE_CALLS.some(c => c.name === t.name)).map(t => t.name);
  const unknown = [...listed].filter(n => !names.includes(n));
  if (uncovered.length) fail('联调用例', `这些站点专用工具没有联调用例：${uncovered.join('、')}。在本文件顶部的 ${'READ_CALLS'}（读）或 ${'WRITE_CALLS'}（写）里各补一条`);
  else if (misfiled.length) fail('联调用例', `这些是写工具（有 confirm 参数），用例要放进 WRITE_CALLS：${misfiled.join('、')}`);
  else if (unknown.length) fail('联调用例', `清单里写了服务器上没有的工具：${unknown.join('、')}（改过名字？）`);
  else pass(`联调用例（站点专用 ${site.length} 个工具都有，其中写工具 ${writeTools.length} 个）`, 0);
}

// ---------- 通用工具 ----------
const home = SITE.home || '/';
// 登录不了就没法往下查：先把登录解决掉
const loggedIn = await ok('登录状态', `${P}_login_status`, {}, /已登录|不用登录/);
if (!loggedIn) {
  await client.close().catch(() => {});
  console.log(rows.join('\n'));
  console.log(`\n还没登录，后面的没法查。先解决登录：在本目录运行  node tools/login-diagnose.mjs  看原因，按它的提示处理；账号密码登录的站点先运行  node cli.mjs login  输入一次账号。`);
  process.exit(1);
}
await ok('取接口（探活请求）', `${P}_get`, { path: SITE.probe.path, max_chars: 800 });
await ok('取首页', `${P}_get`, { path: home, max_chars: 600 }, /【取完】|【未完】/);
await ok('首页上的链接', `${P}_links`, { path: home });
// 分段：先只取一小段，再按提示接着取
try {
  const first = await call(`${P}_get`, { path: home, max_chars: 200 });
  if (first.isError) fail('分段取', `第一次就报错：${brief(first.text)}`);
  else if (!/【未完】/.test(first.text)) pass('分段取（首页内容少于一页，一次取完）', first.ms);
  else {
    const m = first.text.match(/offset=(\d+)/);
    const second = await call(`${P}_get`, { path: home, max_chars: 6000, offset: Number(m?.[1] ?? 200) });
    if (second.isError || !/【取完】|【未完】/.test(second.text)) fail('分段取', `接着取没取到：${brief(second.text)}`);
    else pass('分段取（按提示接着取到了后半段）', second.ms);
  }
} catch (e) {
  fail('分段取', String(e?.message ?? e).split('\n')[0]);
}
// 该拒绝的：只读的闸门和站内的边界
await denied('没登记的 POST 被拒绝', `${P}_get`, { path: '/__mcp_check_not_registered__', method: 'POST', body: '{}' }, /只读/);
if (!SITE.noLogin && !(SITE.readPaths?.length)) await denied('看起来会改数据的 GET 被拒绝', `${P}_get`, { path: '/__mcp_check__/delete?id=1' }, /看起来会改动站点数据/);
await denied('站外地址被拒绝', `${P}_get`, { path: 'https://example.com/' }, /只能访问/);
await denied('相对路径的保存目录被拒绝', `${P}_download`, { url: '/x.bin', save_dir: 'download' }, /绝对路径/);
await denied('站外的下载地址被拒绝', `${P}_download`, { url: 'https://example.com/x.bin' }, /站内|只能/);
await denied('站外的图片地址被拒绝', `${P}_image`, { url: ['https://example.com/x.png'] }, /站内|只能/);

// 下载与看图（给了地址才试）
if (val('--download')) await ok('下载附件', `${P}_download`, { url: val('--download') }, /已下载|已存在/);
if (val('--image')) {
  try {
    const r = await call(`${P}_image`, { url: [val('--image')] });
    if (r.isError) fail('看图', brief(r.text));
    else if (!r.images) fail('看图', `返回里没有图片：${brief(r.text)}`);
    else pass('看图（返回里带图片）', r.ms);
  } catch (e) {
    fail('看图', String(e?.message ?? e).split('\n')[0]);
  }
}

// ---------- 站点专用的工具 ----------
const argsOf = c => (typeof c.args === 'function' ? c.args(lastText) : c.args);
for (const c of READ_CALLS) {
  if (c.mustFail) {
    // 应当报错的：报错了才算通过（不计入「上一个成功调用」）
    const r = await call(c.name, argsOf(c));
    if (!r.isError || !c.mustFail.test(r.text)) fail(`专用 ${c.name}（应当报错）`, `报错不对：${brief(r.text)}`);
    else pass(`专用 ${c.name}（应当报错，报得对）`, r.ms);
  } else await ok(`专用 ${c.name}`, c.name, argsOf(c), c.expect);
}
const auditFile = path.join(process.env.MCP_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'audit.log');
const auditCount = () => {
  try {
    return fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};
if (argv.includes('--write') && WRITE_CALLS.length) {
  // 客户端弹窗确认这条路：模拟用户在确认窗口里点了拒绝，必须什么都不提交
  try {
    const c = WRITE_CALLS[0];
    const asker = new Client({ name: `${P}-mcp-check-elicit`, version: '1.0' }, { capabilities: { elicitation: {} } });
    const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    let asked = 0;
    asker.setRequestHandler(ElicitRequestSchema, async () => {
      asked++;
      return { action: 'decline' };
    });
    await asker.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')], env: clientEnv, stderr: 'ignore' }));
    const before = auditCount();
    const t = Date.now();
    const r = await asker.callTool({ name: c.name, arguments: argsOf(c) }, undefined, { timeout: 90000 });
    const txt = (r.content ?? []).map(x => x.text ?? '').join('\n');
    await asker.close().catch(() => {});
    if (!asked) fail(`写 ${c.name}（弹窗确认）`, `客户端能弹窗时没有弹窗问用户：写工具要用 ctx.confirmWrite。返回：${brief(txt)}`);
    else if (auditCount() !== before || !/没有同意/.test(txt)) fail(`写 ${c.name}（弹窗确认）`, `用户拒绝了却好像提交了：${brief(txt)}`);
    else pass(`写 ${c.name}（弹窗里点拒绝 → 没有提交）`, Date.now() - t);
  } catch (e) {
    fail('写（弹窗确认）', String(e?.message ?? e).split('\n')[0].slice(0, 200));
  }
  for (const c of WRITE_CALLS) {
    try {
      const args = argsOf(c);
      if (args && 'confirm' in args) {
        fail(`写 ${c.name}`, 'WRITE_CALLS 的 args 里不要写 confirm：检查会自己先预览、再带确认码提交');
        continue;
      }
      const before = auditCount();
      // 第一步：不带确认码 → 只能是预览，并且给出确认码
      const p = await call(c.name, args);
      const code = /confirm="([0-9a-f]{8})"/.exec(p.text)?.[1];
      if (p.isError) {
        fail(`写 ${c.name}（预览）`, `预览就报错了：${brief(p.text)}`);
        continue;
      }
      if (!/预览/.test(p.text) || !code) {
        fail(`写 ${c.name}（预览）`, `不带确认码时应当只返回预览和确认码（工具要用 ctx.confirmWrite），实际返回：${brief(p.text)}`);
        continue;
      }
      pass(`写 ${c.name}（预览，给出确认码）`, p.ms);
      // 第二步：Agent 自作主张带 confirm=true → 仍然不能提交
      const t = await call(c.name, { ...args, confirm: 'true' });
      if (auditCount() !== before || !/预览/.test(t.text)) fail(`写 ${c.name}（confirm=true）`, `不带确认码也提交了：${brief(t.text)}`);
      else pass(`写 ${c.name}（confirm=true 不能提交）`, t.ms);
      // 第三步：带上预览给的确认码 → 真正提交
      await ok(`写 ${c.name}（带确认码提交）`, c.name, { ...args, confirm: code }, c.expect);
    } catch (e) {
      fail(`写 ${c.name}`, String(e?.message ?? e).split('\n')[0].slice(0, 200));
    }
  }
  if (WRITE_CALLS.length) {
    try {
      const lines = fs.readFileSync(path.join(process.env.MCP_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'audit.log'), 'utf8').trim().split('\n');
      const parsed = lines.map(l => JSON.parse(l));
      const unknown = parsed.filter(l => l.outcome === 'unknown').length;
      pass(`操作记录（共 ${parsed.length} 条，其中结果不确定 ${unknown} 条）`, 0);
    } catch (e) {
      fail('操作记录', `audit.log 读不出来：${String(e.message).slice(0, 120)}`);
    }
  }
}

await client.close().catch(() => {});
console.log(rows.join('\n'));
console.log(bad ? `\n联调没过：${bad} 项不过（共 ${rows.length} 项，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）。按每条后面的说明处理。` : `\n联调通过：${rows.length} 项全过，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒。`);
setTimeout(() => process.exit(bad ? 1 : 0), 200);
