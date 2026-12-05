#!/usr/bin/env node
// 静态检查：不联网、不登录，几秒钟把站点设定（lib/config.mjs）和专用工具（lib/site.mjs）里常见的错和隐患查一遍。
// ✗ 是一定要改的（打包时会拦下），⚠ 是要看一眼的。
// 用法：node tools/lint.mjs        有 ✗ 时退出码为 1
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE } from '../lib/config.mjs';
import { GET_DENY_WORDS } from '../lib/http.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rows = [];
let errors = 0;
let warns = 0;
const bad = (what, how) => {
  errors++;
  rows.push(`✗ ${what}\n    怎么改：${how}`);
};
const warn = (what, how) => {
  warns++;
  rows.push(`⚠ ${what}\n    建议：${how}`);
};
const good = what => rows.push(`✓ ${what}`);

const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
// 去掉注释：例子都是注释着的，不算真代码
const code = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const siteSrc = code(read('lib/site.mjs'));
const configSrc = read('lib/config.mjs');

// ---------- 基本设定 ----------
if (!/^[a-z][a-z0-9_]*$/.test(String(SITE.prefix))) bad(`工具名前缀「${SITE.prefix}」不合规`, '只用小写字母开头，只含小写字母、数字、下划线（lib/config.mjs 的 prefix）');
else if (SITE.prefix.length > 16) warn(`工具名前缀「${SITE.prefix}」有点长`, '前缀会出现在每个工具名前面，短一点 Agent 好认（jira、oa、kb）');
let baseUrl = null;
try {
  baseUrl = new URL(SITE.base);
  if (!/^https?:$/.test(baseUrl.protocol) || baseUrl.search || baseUrl.hash || SITE.base.endsWith('/')) throw new Error();
} catch {
  bad(`站点根地址 base 写法不对：${SITE.base}`, '写成 https://主机 或 https://主机/路径，不带参数、#、末尾斜杠');
}
if (baseUrl) {
  const h = baseUrl.host.toLowerCase();
  const allowed = (SITE.hosts ?? []).some(a => {
    const d = String(a).toLowerCase().replace(/^\./, '');
    return h === d || h.endsWith('.' + d);
  });
  if (!allowed) bad(`hosts 里没有站点自己的主机 ${h}`, `把 '${h}' 加进 hosts`);
  if (baseUrl.protocol === 'http:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(baseUrl.hostname)) warn('站点用的是 http（不加密）', '有 https 就换成 https：登录凭据走明文网络容易被截');
}
if (!String(SITE.home ?? '/').startsWith('/')) bad(`home 要以 / 开头：${SITE.home}`, "写成 '/' 或 '/index' 这样的站内路径");
if (/__(PREFIX|TITLE|BASE|HOST)__/.test(configSrc)) bad('lib/config.mjs 里还有没替换的占位符', '用 node <技能>/scripts/init.mjs 新建项目，不要手工拷模板');

// ---------- 登录 ----------
if (!SITE.noLogin) {
  const p = SITE.probe?.path;
  if (!p) bad('没有填探活请求 probe', "填一个没登录时一定露馅的只读请求，比如 probe: { path: '/api/me' }（references/recon.md 第 3 节）");
  else if ((p === '/' || p === SITE.home) && !SITE.probe.loggedIn) warn(`探活用的是首页（${p}）`, '很多站点没登录时首页也正常返回，判不出登录失效。换成「当前用户信息」一类的接口，或给 probe 写 loggedIn 判定');
  if (SITE.passwordLogin) {
    const body = JSON.stringify(SITE.passwordLogin.json ?? SITE.passwordLogin.form ?? {});
    if (!body.includes('"USER"') || !body.includes('"PASS"')) bad('passwordLogin 的请求体里没有 USER、PASS 两个占位', "写成 json: { username: 'USER', password: 'PASS' }，底座会换成用户输入的账号密码");
    if (!SITE.passwordLogin.path) bad('passwordLogin 没有 path', '填登录接口的站内路径');
  }
  if (SITE.portal) {
    try {
      new URL(SITE.portal);
    } catch {
      bad(`portal 写法不对：${SITE.portal}`, "写成门户的来源，如 'https://sso.example.com'");
    }
  }
  if (SITE.storageAuth && typeof SITE.storageAuth.headers !== 'function') bad('storageAuth.headers 不是函数', "写成 headers: items => ({ Authorization: `Bearer ${items.token}` })");
  if (SITE.customLogin && typeof SITE.customLogin !== 'function') bad('customLogin 不是函数', '写成 async ({ credentials, api, addCookies, setStorage }) => { … }');
}
if (SITE.sign && typeof SITE.sign !== 'function') bad('sign 不是函数', '写成 ({ method, url, headers, body }) => ({ 请求头 })');
if (!(SITE.authStatus ?? []).length) warn('authStatus 是空的', '至少留 401，不然被拒时认不出是登录失效');

// ---------- 读的边界 ----------
const deny = new Set(SITE.getDenyWords ?? GET_DENY_WORDS);
const wordsOf = s => String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
for (const p of SITE.postPaths ?? []) {
  const hit = wordsOf(p instanceof RegExp ? p.source : p).find(w => deny.has(w));
  if (hit) warn(`postPaths 里的 ${p} 带着「${hit}」，像是会改数据的接口`, '只有确认只查不写的接口才登记进 postPaths；会改数据的做成写工具，登记进 writes');
}
for (const p of SITE.getAllow ?? []) if (typeof p === 'string' && !p.startsWith('/')) warn(`getAllow 里的 ${p} 不是以 / 开头的路径`, '写成站内路径（相对站点根地址），或用正则');

// ---------- 写 ----------
const writes = SITE.writes ?? {};
for (const [k, w] of Object.entries(writes)) {
  if (!w?.path || !String(w.path).startsWith('/')) bad(`writes.${k} 的 path 不对：${w?.path}`, '写成以 / 开头的站内路径，路径里的参数写成 {id}');
  if (!w?.confirm) bad(`writes.${k} 没有 confirm（一句话说明这一步做什么）`, "加上 confirm: '新建一张工单' 这样的话，它会出现在给用户看的预览里");
  if (String(w?.method ?? 'POST').toUpperCase() === 'GET') warn(`writes.${k} 用的是 GET`, '会改数据的接口一般不是 GET；确认站点确实这么做');
  if (/delete|remove|destroy|drop|删除/i.test(`${k} ${w?.confirm ?? ''} ${w?.method ?? ''}`) && !w?.irreversible) warn(`writes.${k} 看起来是删除，但没标 irreversible`, '撤不回的操作加 irreversible: true，预览里会醒目提示');
}
const used = new Set([...siteSrc.matchAll(/\b(?:writeRequest|upload)\(\s*['"`](\w+)['"`]/g)].map(m => m[1]));
const gated = new Set([...siteSrc.matchAll(/confirmWrite\(\s*\{[^}]*?\bkeys?\s*:\s*\[?\s*['"`](\w+)/g)].map(m => m[1]));
for (const k of used) {
  if (!writes[k]) bad(`lib/site.mjs 里调用了没登记的写操作「${k}」`, `在 lib/config.mjs 的 writes 里登记 ${k}（方法、路径、confirm）`);
}
if (used.size && !/confirmWrite\(|confirmGate\(/.test(siteSrc)) bad('lib/site.mjs 里有写操作，却没有用 ctx.confirmWrite', '照 lib/site.mjs 的例二：先 const gate = await ctx.confirmWrite({ key, payload, confirm })，没确认就返回 gate.preview');
for (const k of used) if (gated.size && !gated.has(k) && writes[k]) warn(`写操作「${k}」没找到对应的 ctx.confirmWrite({ key: '${k}' … })`, '每个写工具都先过确认；一次确认多步时用 keys: [...]');
for (const k of Object.keys(writes)) if (!used.has(k)) warn(`writes 里登记了「${k}」，但没有工具用它`, '没用到的登记删掉，或者补上对应的写工具');

// ---------- 专用工具 ----------
const tools = [...siteSrc.matchAll(/registerTool\(\s*`\$\{P\}_(\w+)`/g)].map(m => `${SITE.prefix}_${m[1]}`);
if (tools.length && !(SITE.notes ?? []).length) warn(`有 ${tools.length} 个专用工具，但站点设定的 notes 是空的`, '每种工具一句话写进 notes：什么时候用、怎么配合，Agent 拉起服务器时会看到');
const check = read('tools/mcp-check.mjs');
const checkCode = code(check);
for (const t of tools) {
  const short = t.slice(SITE.prefix.length + 1);
  if (!new RegExp(`\\$\\{P\\}_${short}\\b|['"\`]${t}['"\`]`).test(checkCode)) bad(`专用工具 ${t} 在 tools/mcp-check.mjs 里没有联调用例`, `在 READ_CALLS（读）或 WRITE_CALLS（写）里补一条 { name: \`\${P}_${short}\`, args: {…}, expect: /…/ }`);
}

// ---------- 凭据不进代码 ----------
const SECRET = /(password|passwd|pwd|secret|token|api[_-]?key|cookie)\s*[:=]\s*['"][^'"\s]{6,}['"]/i;
for (const rel of ['lib/config.mjs', 'lib/site.mjs']) {
  code(read(rel))
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (SECRET.test(line)) bad(`${rel}:${i + 1} 像是写死了密码、令牌或凭据`, '账号密码走 node cli.mjs login；令牌从站点现取（csrf、customLogin、storageAuth）');
    });
}

if (!errors && !warns) good('站点设定和专用工具没有发现问题');
console.log(`== ${SITE.name} 静态检查 ==\n`);
console.log(rows.join('\n'));
console.log(errors ? `\n静态检查没过：${errors} 处要改${warns ? `，${warns} 处建议看看` : ''}。` : warns ? `\n静态检查通过，有 ${warns} 处建议看看。` : '\n静态检查通过。');
process.exit(errors ? 1 : 0);
