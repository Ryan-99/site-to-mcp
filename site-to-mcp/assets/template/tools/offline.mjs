#!/usr/bin/env node
// 离线核对：不联网、不开浏览器，把底座里容易出错的地方逐个过一遍（登录态识别、站内跳转、接口信封、
// 输出预算、链接与表单解析、写操作的闸门和留痕、下载陷阱、登录判定与存盘）。
// 改过 lib 里的任何文件后跑一次。全程用样例站点和假的网络响应，不碰真站点；登录态和操作记录写进临时目录，跑完删掉。
// 用法：node tools/offline.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-offline-'));
process.env.MCP_HOME = tmp;

const { SITE, ACCOUNT_FILE, AUTH_DIR, AUDIT_FILE, SESSION_FILE, hostAllowed, safeName } = await import('../lib/config.mjs');
const H = await import('../lib/http.mjs');
const B = await import('../lib/budget.mjs');
const T = await import('../lib/text.mjs');
const L = await import('../lib/links.mjs');
const W = await import('../lib/write.mjs');
const D = await import('../lib/download.mjs');
const I = await import('../lib/image.mjs');
const A = await import('../lib/auth.mjs');

// 站点设定换成样例站点（只在本进程内，不写回文件）：信封的成功码也换回常规的，不然这个站自己的设定会干扰核对
Object.assign(SITE, {
  base: 'https://site.test',
  hosts: ['site.test', 'cdn.test'],
  home: '/',
  noLogin: false,
  probe: { path: '/api/me' },
  okCodes: [0, 200],
  authMessage: /未登录|请先登录|请重新登录|登录(已|过期|失效)|unauthori[sz]ed|not logged in/i,
  portal: '',
  storageAuth: null,
  passwordLogin: null,
  envelope: null,
  postPaths: [],
  writes: {},
  csrf: null,
  headers: {},
});

// ---------- 假的网络 ----------
const realFetch = globalThis.fetch;
const queue = [];
const calls = [];
const mockFetch = async (url, init = {}) => {
  calls.push({ url: String(url), init });
  const next = queue.shift();
  if (next === undefined) throw new Error(`多发了一个没有准备响应的请求：${url}`);
  if (next instanceof Error) throw next;
  return new Response(next.body ?? '', { status: next.status ?? 200, headers: next.headers ?? {} });
};
globalThis.fetch = mockFetch;
const reply = (status, body, headers) => queue.push({ status, body, headers });
const boom = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('aborted'), { code: 'ECONNRESET' }) });
const header = (call, name) => {
  const h = call.init.headers ?? {};
  const key = Object.keys(h).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? '' : String(h[key]);
};
const reset = () => {
  queue.length = 0;
  calls.length = 0;
  H.loadCookies([]);
  H.loadStorage(null);
  Object.assign(SITE, { base: 'https://site.test', hosts: ['site.test', 'cdn.test'], portal: '', storageAuth: null, postPaths: [], writes: {}, csrf: null, probe: { path: '/api/me' }, loginUrl: /\/(login|signin)([/?#.]|$)/i });
};

// ---------- 核对框架 ----------
let n = 0;
const bad = [];
const check = async (name, fn) => {
  try {
    await fn();
    n++;
  } catch (e) {
    bad.push(`${name}：${String(e?.message ?? e).split('\n')[0].slice(0, 220)}`);
  }
};
const assert = (c, m) => {
  if (!c) throw new Error(m);
};
const eq = (a, b, m) => assert(JSON.stringify(a) === JSON.stringify(b), `${m}：得到 ${JSON.stringify(a)}，应为 ${JSON.stringify(b)}`);
const rejects = async (fn, match, cls) => {
  try {
    await fn();
  } catch (e) {
    if (cls && !(e instanceof cls)) throw new Error(`报错类型不对：${e.name} ${e.message}`);
    if (match && !match.test(String(e.message))) throw new Error(`报错内容不对：${e.message}`);
    return e;
  }
  throw new Error('应当报错却没有');
};

// ---------- 引用检查：每个脚本从本项目模块里引用的名字都真实存在（引错了来源，语法检查发现不了，一启动才崩）----------
await check('引用：每个脚本引用的导出名都存在', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const list = ['server.mjs', 'cli.mjs', ...['lib', 'tools'].flatMap(d => fs.readdirSync(path.join(root, d)).filter(f => f.endsWith('.mjs')).map(f => `${d}/${f}`))];
  const exportCache = new Map();
  const exportsOf = async rel => {
    if (!exportCache.has(rel)) exportCache.set(rel, new Set(Object.keys(await import(new URL(`../${rel}`, import.meta.url)))));
    return exportCache.get(rel);
  };
  let count = 0;
  for (const f of list) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/^import\s+([^;]*?)\s+from\s+['"](\.[^'"]+)['"]/gm)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[2]));
      if (target.startsWith('..')) continue;
      count++;
      const clause = m[1].replace(/\{[^}]*\}/, '');
      const named = (m[1].match(/\{([^}]*)\}/)?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean).map(s => s.split(/\s+as\s+/)[0].trim());
      const ex = await exportsOf(target);
      for (const n of named) assert(ex.has(n), `${f} 引用了 ${target} 里不存在的导出「${n}」`);
      const def = clause.replace(/,/g, '').trim();
      if (def && !def.startsWith('*')) assert(ex.has('default'), `${f} 把 ${target} 当默认导出引入，但它没有默认导出`);
    }
  }
  assert(count >= 10, `只找到 ${count} 条引用，检查本身可能失效了`);
});

// 一张 1×1 的 PNG（看图核对用；按文件头认类型，所以内容头几个字节得对）
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// ---------- 输出预算 ----------
await check('预算：短内容原样返回', () => assert(B.withinBudget('x'.repeat(1000)) === 'x'.repeat(1000), '内容被改了'));
await check('预算：超长内容截到上限以内并留说明', () => {
  const out = B.withinBudget(Array.from({ length: 5000 }, (_, i) => `第 ${i} 行 内容内容内容内容内容内容`).join('\n'));
  assert(B.bytes(out) <= B.OUTPUT_BUDGET, `截断后仍有 ${B.bytes(out)} 字节`);
  assert(/输出超长/.test(out), '没有截断说明');
  assert(B.bytes(out) > B.OUTPUT_BUDGET - 400, '截得太狠');
});
await check('预算：清单逐行装，装不下的说明还有多少', () => {
  const r = B.fitLines([1, 2, 3, 4], { line: x => `行${x}`, budget: 12 }); // 每行 4 字节加 1 字节换行
  eq(r.shown, 2, '装下的行数');
  eq(r.dropped, 2, '没装下的行数');
});
await check('预算：字节数按 UTF-8 算', () => eq(B.bytes('中文'), 6, '「中文」的字节数'));

// ---------- 文字 ----------
await check('文字：清掉高亮标签和转义字符', () => eq(T.plain('<em>零信任</em>&nbsp;方案<br/>'), '零信任 方案', '清理结果'));
await check('文字：网页转纯文本，表格一行一条、脚本不留', () => {
  const lines = T.html2text('<p>甲</p><table><tr><td>1</td><td>2</td></tr></table><script>var x = "</p>";</script><p>乙</p>').split('\n').filter(Boolean);
  eq(lines, ['甲', '1 | 2 |', '乙'], '行');
});
await check('文字：接口结构速览', () => {
  const s = T.shape('{"code":0,"data":{"list":[{"id":1,"title":"甲"}]}}');
  assert(/code=0/.test(s) && /list: array\(1\)/.test(s) && /list\[0\]\.id: number = 1/.test(s), s);
});
await check('文字：文件名筛选的写法', () => {
  eq(T.parseNameFilter('商密 GA|LS'), [['商密', 'ga'], ['ls']], '分组');
  const m = T.makeNameMatcher('商密 GA|LS', '旧版');
  assert(m('华东区商密GA认证方案.pdf'), '应当匹配');
  assert(!m('清单.pdf'), '不应当匹配');
  assert(!m('商密GA旧版.pdf'), '带排除词的不应当匹配');
});
await check('文字：文件大小', () => {
  eq(T.fmtSize(1536), '1.50KB', '1536 字节');
  eq(T.fmtSize(500), '500B', '500 字节');
});

// ---------- 链接与表单 ----------
const PAGE = 'https://site.test/tickets/new';
const HTML = `<html><body>
<a href="/files/handbook.pdf?download=1">手册</a>
<a href="/download?id=9">附件</a>
<a href="/tickets">工单</a>
<a href="https://other.test/x">站外</a>
<img src="/static/logo.png" alt="标志">
<img src="data:image/png;base64,xxxx">
<form action="/tickets" method="post"><input type="hidden" name="_csrf" value="t1"><input name="title" value="">
<select name="priority"><option>低</option><option selected>高</option></select><textarea name="body">内容</textarea>
<input type="submit" value="提交"><input type="checkbox" name="urgent" checked value="1"><input type="checkbox" name="cc" value="1"></form>
</body></html>`;
await check('链接：分出附件、链接、图片并补全地址', () => {
  const r = L.extractLinks(HTML, PAGE);
  eq(r.attachments.map(a => a.href), ['https://site.test/files/handbook.pdf?download=1', 'https://site.test/download?id=9'], '附件');
  eq(r.links.map(a => a.href), ['https://site.test/tickets', 'https://other.test/x'], '链接');
  eq(r.images, [{ src: 'https://site.test/static/logo.png', alt: '标志' }], '图片');
});
await check('表单：取出提交地址、方法和要带的字段', () => {
  const f = L.formFields(HTML, PAGE);
  eq(f.action, 'https://site.test/tickets', '提交地址');
  eq(f.method, 'POST', '方法');
  eq(f.fields, { _csrf: 't1', title: '', priority: '高', body: '内容', urgent: '1' }, '字段（隐藏字段要带、按钮和没勾的不带）');
});

// ---------- 站点设定与地址 ----------
await check('设定：只认允许的主机和它们的子域', () => {
  for (const h of ['site.test', 'a.site.test', 'cdn.test', 'A.SITE.TEST']) assert(hostAllowed(h), `${h} 应当放行`);
  for (const h of ['evilsite.test', 'site.test.evil', 'site.test.evil.test', 'xsite.test', '']) assert(!hostAllowed(h), `${h} 不应当放行`);
});
await check('设定：文件名去掉系统不允许的字符', () => {
  const s = safeName('a/b:c*?"<>|.pdf  ');
  assert(!/[\\/:*?"<>|]/.test(s) && s.endsWith('.pdf'), s);
  eq(safeName('///'), 'file', '全是非法字符时给个默认名');
});
await check('地址：站内路径补全、站外拒绝', async () => {
  eq(H.toUrl('/a?b=1').href, 'https://site.test/a?b=1', '补全后的地址');
  eq(H.toUrl('https://cdn.test/x').href, 'https://cdn.test/x', '子域地址');
  await rejects(() => H.toUrl('https://evil.test/'), /只能访问/, H.ApiError);
});
await check('地址：系统挂在子路径下时，相对路径都拼在站点根路径下面', async () => {
  reset();
  SITE.base = 'https://corp.test/tools/jira';
  SITE.hosts = ['corp.test'];
  eq(H.toUrl('/api/x').href, 'https://corp.test/tools/jira/api/x', '接口');
  eq(H.toUrl('api/x').href, 'https://corp.test/tools/jira/api/x', '不带斜杠的写法');
  eq(H.siteUrl('/browse/ABC-1'), 'https://corp.test/tools/jira/browse/ABC-1', '给人点的链接');
  reply(200, '%PDF-1.4 test', { 'content-type': 'application/pdf', 'content-length': '13' });
  await D.downloadTo('/files/a.pdf', { dir: path.join(tmp, 'sub') });
  eq(calls[0].url, 'https://corp.test/tools/jira/files/a.pdf', '下载地址');
  await rejects(() => D.downloadTo('https://evil.test/x.pdf', { dir: tmp }), /站内/, H.ApiError);
  reset();
  SITE.base = 'https://corp.test/tools/jira';
  SITE.hosts = ['corp.test'];
  reply(200, PNG_BYTES);
  const img = await I.fetchImage('/x.png');
  eq(img.mimeType, 'image/png', '图片取到了');
  eq(calls[0].url, 'https://corp.test/tools/jira/x.png', '图片地址');
});

// ---------- 登录态识别与站内跳转 ----------
await check(`登录态：站点设定的状态码（${SITE.authStatus.join('、')}）算没登录`, async () => {
  reset();
  assert(SITE.authStatus.length >= 1, '站点设定里至少要有一个算没登录的状态码');
  for (const code of SITE.authStatus) {
    reply(code, '');
    await rejects(() => H.fetchPage('/x'), new RegExp(`返回了 ${code}`), H.AuthRequiredError);
  }
});
await check('403 不一定是没登录：返回里原话不像登录问题的，按站点的拒绝报，不触发重登', async () => {
  reset();
  const saved = SITE.authStatus;
  SITE.authStatus = [401, 403];
  try {
    reply(403, '{"code":40300,"message":"防伪令牌无效"}');
    const e = await rejects(() => H.fetchPage('/x'), /拒绝了这次请求（HTTP 403）：防伪令牌无效/, H.ApiError);
    assert(!(e instanceof H.AuthRequiredError) && !e.transient, '应当是站点的拒绝，不是登录失效，也不是网络抖动');
    reply(403, '{"message":"没有权限查看这个页面"}');
    await rejects(() => H.fetchPage('/x'), /没有权限查看这个页面/, H.ApiError);
    for (const body of ['{"code":403,"message":"Forbidden"}', '{"code":401,"message":"请重新登录"}', '<html><body>Forbidden</body></html>', '{"code":0,"data":{}}', '[1,2]']) {
      reply(403, body);
      await rejects(() => H.fetchPage('/x'), /返回了 403/, H.AuthRequiredError);
    }
    reply(401, '{"code":40300,"message":"随便什么原话"}');
    await rejects(() => H.fetchPage('/x'), /返回了 401/, H.AuthRequiredError); // 401 不看原话，一律算登录失效
  } finally {
    SITE.authStatus = saved;
  }
});
await check('登录态：被弹到登录页算没登录', async () => {
  reset();
  reply(302, '', { location: 'https://site.test/login?next=/x' });
  reply(200, '<html>请登录</html>');
  await rejects(() => H.fetchPage('/x'), /登录页/, H.AuthRequiredError);
});
await check('登录态：被送去统一身份门户算没登录', async () => {
  reset();
  SITE.portal = 'https://portal.test';
  reply(302, '', { location: 'https://portal.test/sso?x=1' });
  await rejects(() => H.fetchPage('/x'), /登录页/, H.AuthRequiredError);
});
await check('登录态：跳到别的站外地址直接停', async () => {
  reset();
  reply(302, '', { location: 'https://evil.test/x' });
  await rejects(() => H.fetchPage('/x'), /站外/, H.ApiError);
});
await check('登录态：站内跳转正常跟过去', async () => {
  reset();
  reply(302, '', { location: '/next' });
  reply(200, 'ok');
  const r = await H.fetchPage('/x');
  eq(r.url.href, 'https://site.test/next', '最终地址');
  assert((await r.text()) === 'ok', '内容');
});
await check('凭据：按域匹配发送，删除指令照做，过期的不留', async () => {
  reset();
  H.addCookies([{ name: 'b', value: 'old', domain: 'site.test' }]);
  reply(200, '', [
    ['set-cookie', 'a=1; Path=/'],
    ['set-cookie', 'b=2; Max-Age=0'],
    ['set-cookie', 'c=3; Domain=cdn.test; Path=/'],
    ['set-cookie', 'd=4; Domain=.site.test'],
    ['set-cookie', 'e=5; Expires=Wed, 21 Oct 2015 07:28:00 GMT'],
  ]);
  await H.fetchPage('/x');
  reply(200, 'ok');
  await H.fetchPage('/y');
  const sent = header(calls[1], 'cookie');
  assert(/(^|; )a=1/.test(sent), `a 没带上：${sent}`);
  assert(!/(^|; )b=/.test(sent), `b 应当被删掉却还在：${sent}`);
  assert(/(^|; )d=4/.test(sent), `d 没带上：${sent}`);
  assert(!/(^|; )[ce]=/.test(sent), `c 只属于子域、e 已过期：${sent}`);
  assert(/(^|; )c=3/.test(H.cookieHeader('cdn.test')), '子域请求没带 c');
  assert(/(^|; )b=old/.test(header(calls[0], 'cookie')), '第一条请求应当带原来的 b');
});
await check('凭据：登录信息在浏览器本地存储时拼进请求头', async () => {
  reset();
  SITE.storageAuth = { keys: ['token'], headers: items => ({ Authorization: `Bearer ${items.token}` }) };
  H.setStorage({ token: 'abc', other: 'x' });
  reply(200, 'ok');
  await H.fetchPage('/z');
  eq(header(calls[0], 'authorization'), 'Bearer abc', '请求头');
  assert(H.hasSession(), '应当算有登录态');
});
await check('请求：表单、JSON、地址参数按各自格式发出', async () => {
  reset();
  reply(200, 'ok');
  reply(200, 'ok');
  await H.fetchPage('/f', { method: 'POST', form: { a: '1 2' } });
  await H.fetchPage('/j?x=1', { method: 'POST', json: { a: 1 }, params: { y: 2 } });
  eq(calls[0].init.method, 'POST', '表单方法');
  eq(calls[0].init.body, 'a=1+2', '表单内容');
  assert(/x-www-form-urlencoded/.test(header(calls[0], 'content-type')), '表单类型头');
  eq(calls[1].url, 'https://site.test/j?x=1&y=2', '地址参数');
  eq(calls[1].init.body, '{"a":1}', 'JSON 内容');
  assert(/application\/json/.test(header(calls[1], 'content-type')), 'JSON 类型头');
});

// ---------- 接口信封 ----------
await check('信封：JSON 前面带脚本也能读', () => eq(H.parseJson('<script>var a = 1;</script>\n{"code":0,"data":1}').data, 1, '解析结果'));
await check('信封：返回登录页时认出来', () => rejects(() => H.parseJson('<html><head><title>用户登录</title></head></html>', 200), /登录已失效/, H.AuthRequiredError));
await check('信封：不是数据时报 HTTP 状态', () => rejects(() => H.parseJson('oops', 502), /没有返回数据 \(HTTP 502\)/, H.ApiError));
await check('信封：四种状态的判定', () => {
  eq(H.envelopeState({ code: 0 }), 'ok', '成功');
  eq(H.envelopeState({ code: 401, message: '请先登录' }), 'auth', '没登录');
  eq(H.envelopeState({ code: 500, message: '参数错误' }), 'error', '失败');
  eq(H.envelopeState([1, 2]), 'none', '数组没有信封');
  eq(H.envelopeState({ list: [] }), 'none', '没有 code');
});
await check('信封：解包出 data，失败时带原话报错', async () => {
  eq(H.unwrap({ code: 0, data: { id: 5 } }), { id: 5 }, 'data');
  eq(H.unwrap({ code: 0, list: [] }), { code: 0, list: [] }, '没有 data 时给整体');
  await rejects(() => H.unwrap({ code: 500, message: '参数错误' }), /^参数错误$/, H.ApiError);
});
await check('信封：自定义判定优先', () => {
  SITE.envelope = j => (j?.ok === false ? 'error' : 'ok');
  eq(H.envelopeState({ ok: false }), 'error', '自定义');
  SITE.envelope = null;
});
await check('接口：apiAuth 解包并返回 data', async () => {
  reset();
  reply(200, '{"code":0,"data":{"id":5}}');
  eq(await H.apiAuth('/i'), { id: 5 }, '返回');
  assert(/application\/json/.test(header(calls[0], 'accept')), '接口请求应当声明要 JSON');
});

// ---------- 登录失效自动重登（只读请求）----------
await check('重登：登录失效时重登一次再重发', async () => {
  let hook = 0;
  let tries = 0;
  H.setReloginHook(async () => {
    hook++;
    return { loggedIn: true };
  });
  const out = await H.withRelogin(async () => {
    if (++tries === 1) throw new H.AuthRequiredError();
    return 'ok';
  });
  assert(out === 'ok' && hook === 1 && tries === 2, `重试了 ${tries} 次、重登了 ${hook} 次`);
});
await check('重登：登不上时把原因报出来，不重发', async () => {
  H.setReloginHook(async () => {
    throw new H.ApiError('自动登录没有通过');
  });
  let tries = 0;
  await rejects(() => H.withRelogin(async () => {
    tries++;
    throw new H.AuthRequiredError();
  }), /自动登录没有通过/, H.ApiError);
  eq(tries, 1, '不应当重发');
});
await check('重登：别的错误不触发重登', async () => {
  let hook = 0;
  H.setReloginHook(async () => {
    hook++;
    return { loggedIn: true };
  });
  await rejects(() => H.withRelogin(async () => {
    throw new H.ApiError('服务器 500');
  }), /服务器 500/);
  eq(hook, 0, '不应当重登');
  H.setReloginHook(null);
});

// ---------- 网络错误 ----------
await check('证书：内部签发的证书要报出能照着做的办法，不算网络抖动', async () => {
  reset();
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED']) {
    queue.push(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('unable to verify'), { code }) }));
    const e = await rejects(() => H.fetchRetry('https://site.test/a', { timeoutMs: 5000 }), /校验不了.+的证书（.+）.+NODE_USE_SYSTEM_CA.+NODE_EXTRA_CA_CERTS/, H.ApiError);
    assert(!e.transient, '证书问题不是「请求可能已发出」，不该按网络抖动处理');
    assert(e.code === code, '应当带上原始错误码');
  }
  eq(calls.length, 3, '证书错误不重试');
});
await check('网络：连接被重置时只读请求换新连接重试一次', async () => {
  reset();
  queue.push(boom());
  reply(200, 'ok');
  const r = await H.fetchRetry('https://site.test/a', { timeoutMs: 5000 });
  assert((await r.text()) === 'ok' && calls.length === 2, `发了 ${calls.length} 次`);
});
await check('网络：不许重试时报成一句能看懂的话并带上「不确定」标记', async () => {
  reset();
  queue.push(boom());
  const e = await rejects(() => H.fetchRetry('https://site.test/a', { timeoutMs: 5000, retry: false }), /连接.+失败/, H.ApiError);
  assert(e.transient === true, '应当标记为请求可能已发出');
  eq(calls.length, 1, '不应当重发');
});
await check('网络：超时', async () => {
  reset();
  globalThis.fetch = async () => {
    throw Object.assign(new Error('x'), { name: 'TimeoutError' });
  };
  await rejects(() => H.fetchRetry('https://site.test/a', { timeoutMs: 50 }), /0\.05 秒内没有响应/, H.ApiError);
  globalThis.fetch = mockFetch;
});

// ---------- 写操作 ----------
const WRITES = {
  demo_create: { method: 'POST', path: '/api/items', confirm: '新建一条记录' },
  demo_update: { method: 'PATCH', path: '/api/items/{id}', confirm: '修改一条记录' },
  demo_upload: { method: 'POST', path: '/api/upload', fileField: 'file', confirm: '上传一个附件' },
};
await check('写：没登记的接口一律不放行，请求都不发', async () => {
  reset();
  SITE.writes = WRITES;
  await rejects(() => W.writeRequest('not_registered', { json: { a: 1 } }), /没有在站点设定的 writes 里登记/, H.ApiError);
  await rejects(() => W.upload('not_registered', { file: import.meta.filename }), /writes 里登记/, H.ApiError);
  eq(calls.length, 0, '不应当发请求');
});
await check('写：路径里的参数缺了就不发', async () => {
  reset();
  SITE.writes = WRITES;
  await rejects(() => W.writeRequest('demo_update', { json: { a: 1 } }), /缺少路径里的 id/, H.ApiError);
  eq(calls.length, 0, '不应当发请求');
});
await check('写：方法和路径以登记为准', async () => {
  reset();
  SITE.writes = WRITES;
  reply(200, '{"code":0,"data":{"id":9}}');
  const r = await W.writeRequest('demo_update', { json: { title: '新标题' }, params: { id: 42 }, method: 'GET', path: '/anything' });
  eq(calls[0].init.method, 'PATCH', '方法');
  eq(calls[0].url, 'https://site.test/api/items/42', '地址');
  eq(r.json.data.id, 9, '返回');
  assert(calls[0].init.redirect === 'manual', '写请求不应当自动跟跳转');
});
await check('写：成功后留一条记录，密码和令牌不记内容、业务字段不误伤', async () => {
  reset();
  SITE.writes = WRITES;
  reply(200, '{"code":0,"data":{"id":9}}');
  await W.writeRequest('demo_create', { json: { title: 'x', password: 'hunter2hunter2', _csrf: 'c1', api_key: 'k1', ticket: 'T-9', monkey: 'm', key: 'kk' } });
  const last = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
  assert(last.key === 'demo_create' && last.outcome === 'ok' && last.method === 'POST' && last.path === '/api/items', JSON.stringify(last));
  eq(last.content, { json: { title: 'x', password: '<hidden>', _csrf: '<hidden>', api_key: '<hidden>', ticket: 'T-9', monkey: 'm', key: '<hidden>' } }, '记录里提交的内容');
  const log = fs.readFileSync(AUDIT_FILE, 'utf8');
  assert(!/hunter2hunter2|"c1"|"k1"|"kk"/.test(log), '密码和令牌不应当出现在记录里');
});
await check('写：网络中断不盲目重发，结果记成「不确定」', async () => {
  reset();
  SITE.writes = WRITES;
  queue.push(boom());
  await rejects(() => W.writeRequest('demo_create', { json: { title: 'y' } }), /网络中断.+核对结果/, H.ApiError);
  eq(calls.length, 1, '不应当重发');
  const last = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
  eq(last.outcome, 'unknown', '记录里的结果');
});
await check('写：站点拒绝时把原话报出来', async () => {
  reset();
  SITE.writes = WRITES;
  reply(200, '{"code":1,"message":"名字重复"}');
  await rejects(() => W.writeRequest('demo_create', { json: { title: 'x' } }), /拒绝了这次操作：名字重复/, H.ApiError);
  const last = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
  assert(last.outcome === 'failed' && /名字重复/.test(last.error), JSON.stringify(last));
});
await check('写：没登录时说明站点还没处理', async () => {
  reset();
  SITE.writes = WRITES;
  reply(200, '{"code":401,"message":"未登录"}');
  const e = await rejects(() => W.writeRequest('demo_create', { json: {} }), /退出登录.+还没处理/, H.AuthRequiredError);
  assert(e instanceof H.AuthRequiredError, '应当是登录失效类错误（只读流程会据此重登）');
});
await check('写：HTTP 403 但信封说是防伪令牌问题时按信封报', async () => {
  reset();
  SITE.writes = WRITES;
  reply(403, '{"code":1,"message":"CSRF token invalid"}');
  await rejects(() => W.writeRequest('demo_create', { json: {} }), /拒绝了这次操作：CSRF token invalid/, H.ApiError);
});
await check('写：没有信封的失败按状态码报', async () => {
  reset();
  SITE.writes = WRITES;
  reply(500, '<html><body>server error</body></html>');
  await rejects(() => W.writeRequest('demo_create', { json: {} }), /没有接受这次操作（HTTP 500）/, H.ApiError);
});
await check('写：防伪令牌在 cookie 里时带进请求头和表单体', async () => {
  reset();
  SITE.writes = WRITES;
  SITE.csrf = { from: 'cookie', name: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN', field: '_csrf' };
  H.addCookies([{ name: 'XSRF-TOKEN', value: 'tok123', domain: 'site.test' }]);
  reply(200, '{"code":0}');
  await W.writeRequest('demo_create', { json: { title: 'x' } });
  eq(header(calls[0], 'x-xsrf-token'), 'tok123', '请求头');
  eq(JSON.parse(calls[0].init.body)._csrf, 'tok123', '请求体里的字段');
});
await check('写：防伪令牌要从接口现取', async () => {
  reset();
  SITE.writes = WRITES;
  SITE.csrf = { from: 'json', path: '/api/csrf', pick: 'data.token', header: 'X-CSRF-Token' };
  reply(200, '{"code":0,"data":{"token":"t9"}}');
  reply(200, '{"code":0}');
  await W.writeRequest('demo_create', { json: { title: 'x' } });
  eq(calls[0].url, 'https://site.test/api/csrf', '先取令牌');
  eq(header(calls[1], 'x-csrf-token'), 't9', '请求头');
  assert(!JSON.parse(calls[1].init.body)._csrf, '没设 field 时不往请求体里放');
});
await check('写：防伪令牌在页面 meta 里', async () => {
  reset();
  SITE.writes = WRITES;
  SITE.csrf = { from: 'meta', page: '/tickets/new', name: 'csrf-token', field: '_csrf' };
  reply(200, '<html><head><meta name="csrf-token" content="m7"></head></html>');
  reply(200, '{"code":0}');
  await W.writeRequest('demo_create', { form: { title: 'x' } });
  eq(new URLSearchParams(calls[1].init.body).get('_csrf'), 'm7', '表单里的令牌字段');
  eq(header(calls[1], 'x-csrf-token'), '', '没设 header 时不加请求头');
});
await check('写：取不到防伪令牌就不发请求', async () => {
  reset();
  SITE.writes = WRITES;
  SITE.csrf = { from: 'cookie', name: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' };
  reply(200, '{"code":0}');
  await rejects(() => W.writeRequest('demo_create', { json: {} }), /没拿到防伪令牌/, H.ApiError);
  eq(calls.length, 0, '不应当发请求');
});
await check('写：登记了不带防伪令牌的接口就不带', async () => {
  reset();
  SITE.writes = { ...WRITES, plain: { method: 'POST', path: '/api/plain', csrf: false } };
  SITE.csrf = { from: 'cookie', name: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' };
  reply(200, '{"code":0}');
  await W.writeRequest('plain', { json: {} });
  eq(header(calls[0], 'x-xsrf-token'), '', '不应当带请求头');
});
await check('写：预览只列内容、不发请求', async () => {
  reset();
  const p = W.previewOf('新建一条记录', { title: 'x', password: 'hunter2hunter2' });
  assert(/这是预览/.test(p) && /将要做的事：新建一条记录/.test(p) && /"title": "x"/.test(p) && !p.includes('hunter2hunter2'), p);
  eq(calls.length, 0, '不应当发请求');
});
await check('上传：文件不存在就不发', async () => {
  reset();
  SITE.writes = WRITES;
  await rejects(() => W.upload('demo_upload', { file: path.join(tmp, 'no-such-file.bin') }), /找不到要上传的文件/, H.ApiError);
  eq(calls.length, 0, '不应当发请求');
});
await check('上传：文件放进登记的字段，其他字段一起带', async () => {
  reset();
  SITE.writes = WRITES;
  const file = path.join(tmp, '说明.txt');
  fs.writeFileSync(file, 'hello');
  reply(200, '{"code":0,"data":{"id":"f1"}}');
  const r = await W.upload('demo_upload', { file, fields: { ticket: 1 }, filename: '改名.txt' });
  const fd = calls[0].init.body;
  assert(fd instanceof FormData, '应当是 multipart 表单');
  assert(header(calls[0], 'content-type') === '', 'multipart 的类型头应当由运行时自己定');
  eq([...fd.keys()].sort(), ['file', 'ticket'], '字段');
  eq(fd.get('file').name, '改名.txt', '文件名');
  eq(fd.get('file').type, 'text/plain', '文件类型');
  eq(r.json.data.id, 'f1', '返回');
  const last = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
  eq(last.content, { file: '改名.txt', fields: { ticket: 1 } }, '记录里的内容');
});
await check('记录：一条一行，都是完整的 JSON', () => {
  const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n');
  assert(lines.length >= 8, `应当有至少 8 条，实际 ${lines.length}`);
  for (const l of lines) {
    const j = JSON.parse(l);
    assert(j.at && j.key && j.outcome, l);
  }
});

// ---------- 下载与看图 ----------
await check('下载：从响应头取文件名（含中文和乱码修正）', () => {
  eq(D.filenameFromHeaders(new Headers({ 'content-disposition': "attachment; filename*=UTF-8''%E6%B8%85%E5%8D%95.pdf" })), '清单.pdf', 'RFC 5987 写法');
  const mojibake = Buffer.from('清单.pdf', 'utf8').toString('latin1');
  eq(D.filenameFromHeaders(new Headers({ 'content-disposition': `attachment; filename="${mojibake}"` })), '清单.pdf', '未编码的 UTF-8 文件名');
  eq(D.filenameFromHeaders(new Headers({ 'content-disposition': 'attachment; filename="a b.pdf"' })), 'a b.pdf', '普通写法');
  eq(D.filenameFromHeaders(new Headers({}), '兜底.pdf'), '兜底.pdf', '没有文件名时用兜底的');
});
await check('下载：保存目录必须是绝对路径', () => {
  for (const d of ['download', 'D:Download', '']) assert(/绝对路径/.test((() => { try { D.assertAbsoluteDir(d); return ''; } catch (e) { return e.message; } })()), `${d} 不应当通过`);
  for (const d of ['D:\\Download\\x', '/tmp/x', '\\\\srv\\share']) assert(D.assertAbsoluteDir(d) === d, `${d} 应当通过`);
});
await check('下载：落盘、同名同大小直接复用', async () => {
  reset();
  const dir = path.join(tmp, 'dl');
  const pdf = '%PDF-1.4 test';
  const pdfHeaders = { 'content-type': 'application/pdf', 'content-length': String(pdf.length) };
  reply(200, pdf, pdfHeaders);
  const a = await D.downloadTo('/files/handbook.pdf', { dir });
  assert(a.file === path.join(dir, 'handbook.pdf') && a.bytes === pdf.length && !a.reused && fs.existsSync(a.file), JSON.stringify(a));
  reply(200, pdf, pdfHeaders);
  const b = await D.downloadTo('/files/handbook.pdf', { dir });
  assert(b.reused && b.file === a.file, JSON.stringify(b));
  assert(fs.readdirSync(dir).length === 1, '不应当多出文件');
});
await check('下载：大小不一致时另起序号、不覆盖已有文件', async () => {
  reset();
  const dir = path.join(tmp, 'dl');
  const longer = '%PDF-1.4 test longer';
  reply(200, longer, { 'content-type': 'application/pdf', 'content-length': String(longer.length) });
  const c = await D.downloadTo('/files/handbook.pdf', { dir });
  assert(c.file === path.join(dir, 'handbook (1).pdf') && !c.reused, JSON.stringify(c));
  assert(fs.existsSync(path.join(dir, 'handbook.pdf')), '原来的文件不应当被动');
});
await check('下载：没登录、站外、返回网页都要认出来', async () => {
  reset();
  reply(401, '');
  await rejects(() => D.downloadTo('/files/x.pdf', { dir: tmp }), null, H.AuthRequiredError);
  reply(403, '');
  await rejects(() => D.downloadTo('/files/x.pdf', { dir: tmp }), null, H.AuthRequiredError);
  reply(302, '', { location: 'https://evil.test/x.pdf' });
  await rejects(() => D.downloadTo('/files/x.pdf', { dir: tmp }), /站外/, H.ApiError);
  await rejects(() => D.downloadTo('https://evil.test/x.pdf', { dir: tmp }), /站内/, H.ApiError);
  reset();
  reply(200, '<!doctype html><html><head><title>登录</title></head><body>请登录</body></html>', { 'content-type': 'application/octet-stream' });
  await rejects(() => D.downloadTo('/files/trap.bin', { dir: tmp }), /网页而不是文件/, H.AuthRequiredError);
  assert(!fs.readdirSync(tmp).some(f => f.endsWith('.part')), '不应当留下没下完的文件');
  reply(404, 'not found');
  await rejects(() => D.downloadTo('/files/none.pdf', { dir: tmp }), /不存在或无权下载（HTTP 404）/, H.ApiError);
});
await check('下载：响应头给的长度对不上就当没下完', async () => {
  reset();
  reply(200, '%PDF-1.4 test', { 'content-type': 'application/pdf', 'content-length': '99' });
  await rejects(() => D.downloadTo('/files/short.pdf', { dir: path.join(tmp, 'dl2') }), /下载不完整（13\/99 字节）/, H.ApiError);
  assert(!fs.existsSync(path.join(tmp, 'dl2', 'short.pdf')), '不完整的不应当留下成品文件');
});
await check('看图：按文件头认类型，类型头标错也不怕', async () => {
  reset();
  reply(200, PNG_BYTES, { 'content-type': 'application/octet-stream' });
  const img = await I.fetchImage('/logo.png');
  eq(img.mimeType, 'image/png', '类型');
  eq(img.bytes, PNG_BYTES.length, '大小');
  assert(fs.existsSync(img.file), '本机应当留一份');
});
await check('看图：不是图片、站外地址都停', async () => {
  reset();
  reply(200, '<!doctype html><html><head><title>登录</title></head></html>');
  await rejects(() => I.fetchImage('/x.png'), /不是图片/, H.ApiError);
  reply(404, '');
  await rejects(() => I.fetchImage('/x.png'), /没有取到（HTTP 404）/, H.ApiError);
  reply(302, '', { location: 'https://evil.test/x.png' });
  await rejects(() => I.fetchImage('/x.png'), /站外/, H.ApiError);
  await rejects(() => I.fetchImage('https://evil.test/x.png'), /站内/, H.ApiError);
});

// ---------- 登录判定与会话存盘 ----------
await check('登录判定：信封说没登录、401、自定义判定', async () => {
  reset();
  reply(200, '{"code":401,"message":"未登录"}');
  assert((await A.whoami()) === null, '信封说没登录时应当判没登录');
  reply(200, '{"code":0,"data":{"user":"u"}}');
  eq(await A.whoami(), { loggedIn: true }, '成功时');
  reply(401, '');
  await rejects(() => A.whoami(), null, H.AuthRequiredError);
  SITE.probe = { path: '/api/me', method: 'POST', form: { full: 1 }, loggedIn: r => !!r.json?.user };
  reply(200, '{"user":"u"}');
  eq(await A.whoami(), { loggedIn: true }, '自定义判定通过');
  const probeCall = calls.at(-1);
  eq(probeCall.url, 'https://site.test/api/me', '探活地址');
  eq(probeCall.init.method, 'POST', '探活方法');
  eq(probeCall.init.body, 'full=1', '探活带的表单');
  reply(200, '{"user":null}');
  assert((await A.whoami()) === null, '自定义判定不通过时应当判没登录');
  reset();
});
await check('会话：存盘后再载入，凭据还在', async () => {
  reset();
  H.addCookies([{ name: 'sid', value: 's1', domain: 'site.test' }]);
  A.persistSession({ user: 'u' });
  assert(fs.existsSync(SESSION_FILE) && fs.existsSync(AUTH_DIR), '会话文件应当写进 auth 文件夹');
  H.loadCookies([]);
  assert(!H.hasSession(), '清空后应当算没有登录态');
  A.loadSession();
  eq(H.cookieValue('sid'), 's1', '载入后的凭据');
});
await check('会话：有效时不重新登录，直接放行', async () => {
  reset();
  reply(200, '{"code":0}');
  const me = await A.ensureSession();
  assert(me.loggedIn && !me.autoRelogin, JSON.stringify(me));
  eq(calls.length, 1, '只发一次探活');
});
await check('账号：保存后读得到，环境变量优先', () => {
  delete process.env.SITE_LOGIN_USER;
  delete process.env.SITE_LOGIN_PASS;
  eq(A.credentials(), null, '没保存时');
  A.saveAccount({ user: 'u1', pass: 'p1' });
  eq(A.credentials(), { user: 'u1', pass: 'p1' }, '保存后');
  assert(fs.existsSync(path.join(AUTH_DIR, 'account.json')), '应当保存在登录凭据文件夹');
  process.env.SITE_LOGIN_USER = 'env-u';
  process.env.SITE_LOGIN_PASS = 'env-p';
  eq(A.credentials(), { user: 'env-u', pass: 'env-p' }, '环境变量优先');
  delete process.env.SITE_LOGIN_USER;
  delete process.env.SITE_LOGIN_PASS;
});
await check('账号：接口登录成功后保存会话', async () => {
  reset();
  SITE.passwordLogin = { path: '/api/login', method: 'POST', json: { username: 'USER', password: 'PASS' }, ok: j => j.code === 0 };
  A.saveAccount({ user: '张三', pass: 'pw' });
  reply(200, '{"code":0,"data":{"user":"张三"}}', { 'set-cookie': 'sid=s9; Path=/' });
  reply(200, '{"code":0,"data":{"user":"张三"}}');
  const me = await A.login();
  assert(me.loggedIn, '应当登录成功');
  eq(JSON.parse(calls[0].init.body), { username: '张三', password: 'pw' }, '发给接口的账号密码');
  eq(calls[1].url, 'https://site.test/api/me', '登录后探活');
  assert(H.cookieValue('sid') === 's9', '会话凭据应当在内存里');
  assert(JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')).cookies.some(c => c.name === 'sid' && c.value === 's9'), '会话应当写回会话文件');
  SITE.passwordLogin = null;
});
await check('账号：密码不对时说明原因，不再去试浏览器', async () => {
  reset();
  SITE.passwordLogin = { path: '/api/login', method: 'POST', json: { username: 'USER', password: 'PASS' } };
  A.saveAccount({ user: '张三', pass: '错的' });
  reply(200, '{"code":10001,"message":"用户名或密码不对"}');
  await rejects(() => A.login(), /账号密码登录没有通过：用户名或密码不对/, H.ApiError);
  eq(calls.length, 1, '只发了登录请求');
  SITE.passwordLogin = null;
});
await check('免登录的站点：不探活、不登录，登录态永远算有效', async () => {
  reset();
  SITE.noLogin = true;
  try {
    eq(await A.whoami(), { loggedIn: true }, '登录判定');
    assert((await A.ensureSession()).loggedIn, '应当直接放行');
    eq(calls.length, 0, '不应当发任何请求');
    const e = await rejects(() => A.login(), /不用登录/, H.ApiError);
    assert(/401|403/.test(e.message), '报错里应当提示 401/403 的可能原因');
  } finally {
    SITE.noLogin = false;
  }
});
await check('退出：清掉登录态和账号', () => {
  A.logout();
  assert(!H.hasSession() && !fs.existsSync(SESSION_FILE) && !fs.existsSync(ACCOUNT_FILE), '应当都清掉');
});

// ---------- 注册器：测试模式下绝不去碰这台电脑真实的客户端配置（出过一次「参数没认出来，把测试工具登记进了真实配置」的事）----------
await check('注册器：指定了主目录时只动那个目录，真实配置一个字节不动', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const homeArg = path.join(tmp, 'home');
  const appdata = path.join(homeArg, 'AppData', 'Roaming');
  // 假的主目录里假装装了几家客户端，各带一条原有的登记（新登记加进去后，原有的必须还在）
  const mk = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(homeArg, rel)), { recursive: true });
    fs.writeFileSync(path.join(homeArg, rel), content);
  };
  mk('.zcode/cli/config.json', JSON.stringify({ model: 'x', mcp: { servers: { other: { type: 'stdio', command: 'node', args: ['y'] } } } }));
  mk('.claude.json', JSON.stringify({ mcpServers: { existing: { command: 'npx' } } }));
  mk('.codex/config.toml', 'model = "gpt"\n\n[mcp_servers.existing]\ncommand = "npx"\n');
  // 这台电脑真实的配置：记下改动时间和大小，注册器跑完再比对
  const realHome = os.homedir();
  const realFiles = ['.zcode/cli/config.json', '.claude.json', '.cursor/mcp.json', '.codex/config.toml', '.agents/mcp.json', '.gemini/settings.json', '.codeium/windsurf/mcp_config.json'].map(f => path.join(realHome, f)).filter(f => fs.existsSync(f));
  const stamp = () => realFiles.map(f => {
    const s = fs.statSync(f);
    return `${s.mtimeMs}:${s.size}`;
  });
  const before = stamp();
  const reg = path.join(root, 'tools', 'register.mjs');
  const sandboxEnv = { ...process.env, APPDATA: appdata, LOCALAPPDATA: path.join(homeArg, 'AppData', 'Local') };
  delete sandboxEnv.MCP_HOME;
  const run = args => {
    const r = spawnSync(process.execPath, [reg, ...args], { encoding: 'utf8', env: sandboxEnv });
    assert(r.status === 0, `注册器退出码 ${r.status}：${(r.stderr || r.stdout || '').slice(-240)}`);
    return r.stdout;
  };
  const fakeState = label => {
    const z = JSON.parse(fs.readFileSync(path.join(homeArg, '.zcode/cli/config.json'), 'utf8'));
    const c = JSON.parse(fs.readFileSync(path.join(homeArg, '.claude.json'), 'utf8'));
    const t = fs.readFileSync(path.join(homeArg, '.codex/config.toml'), 'utf8');
    const key = SITE.prefix;
    assert(z.mcp.servers.other && c.mcpServers.existing && /mcp_servers\.existing/.test(t), `${label}：原有的登记被弄丢了`);
    return { added: !!z.mcp.servers[key] && !!c.mcpServers[key] && new RegExp(`mcp_servers\\.${key}\\]`).test(t), entry: z.mcp.servers[key] };
  };
  // 参数的两种写法各跑一遍：空格隔开的、等号连着的。先只读地看一眼它认没认出测试模式（认不出就到此为止，不让它有机会写）
  for (const form of [['--home', homeArg, '--appdata', appdata], [`--home=${homeArg}`, `--appdata=${appdata}`]]) {
    const look = run(['--quiet', ...form]);
    assert(/按 --home 指定的测试目录/.test(look), `注册器没有认出测试模式的参数（${form.join(' ')}），停下不写`);
    run(['--install', '--no-check', '--quiet', ...form]);
    const s = fakeState('登记后');
    assert(s.added, '假主目录里没有写进新登记');
    assert(path.isAbsolute(s.entry.command), '登记的 command 应当是 node 的绝对路径');
    eq(stamp(), before, '这台电脑真实配置的改动时间和大小');
  }
  // 只给 --home、不给 --appdata：依赖 %APPDATA% 的位置也应当落在假主目录里
  assert(/按 --home 指定的测试目录/.test(run(['--quiet', '--home', homeArg])), '只给 --home 时没有认出测试模式');
  run(['--install', '--no-check', '--quiet', '--home', homeArg]);
  run(['--remove', '--no-check', '--quiet', '--home', homeArg, '--appdata', appdata]);
  const after = fakeState('移除后');
  assert(!after.added, '移除后新登记应当没了');
  eq(stamp(), before, '移除之后真实配置不该变');
});

// ---------- 收尾 ----------
globalThis.fetch = realFetch;
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`离线核对 ${n + bad.length} 项：通过 ${n}，不过 ${bad.length}`);
for (const b of bad) console.log(`  ✗ ${b}`);
if (!bad.length) console.log('全部通过。');
setTimeout(() => process.exit(bad.length ? 1 : 0), 200);
