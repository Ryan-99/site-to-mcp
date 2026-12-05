#!/usr/bin/env node
// 接口探针：用独立浏览器打开站点页面，记下页面真实发出的数据请求（方法、地址、参数、返回结构）。
// 摸接口时对照它来写工具。会改动数据的请求（POST、PUT、DELETE 等）前面带 ✎，照着登记到 writes 里。
// 用法：node tools/probe.mjs <页面地址> [更多地址…]     站内路径（如 /tickets）或完整地址
//       （Git Bash 会把 / 开头的参数当成电脑上的路径改掉，这时写成 tickets 或 //tickets）
// 环境变量：
//   PROBE_HOST=api          只看地址里含这个片段的请求
//   PROBE_FULL=1            打印完整请求体、请求头清单与返回正文开头（敏感值照样隐藏）
//   PROBE_CLICK="选择器"    页面加载后点一下第一个匹配的元素（触发搜索、提交等动作），再等 PROBE_CLICK_WAIT_MS 毫秒（默认 3000）
//   PROBE_DOM="选择器"      打印匹配元素的数量与前几个的文字（找页面上有什么）
//   PROBE_WAIT_MS           加载后多等多少毫秒再收尾（默认 2500；页面慢时调大）
//   PROBE_FRAMES            每条实时连接（WebSocket）最多留几帧（默认 12）
//   PROBE_HEADFUL=1         显示浏览器窗口（要自己动手登录、自己点页面时用）
// 已保存的登录态（auth/session.json）会带进浏览器：登录过的站点打开就是登录后的页面。
import fs from 'node:fs';
import { launch, newSiteContext } from '../lib/browser.mjs';
import { SITE, SESSION_FILE } from '../lib/config.mjs';

const ENV = process.env;
const urls = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (!urls.length) {
  console.log(`用法: node tools/probe.mjs <页面地址> [更多地址…]\n例如: node tools/probe.mjs ${SITE.home} 或 node tools/probe.mjs /tickets`);
  process.exit(1);
}
const FULL = ENV.PROBE_FULL === '1';
const P = SITE.prefix;
const SENSITIVE = /(token|hash|sign|secret|key|password|passwd|sid|session|ticket|authorization|cookie|csrf|xsrf)/i;

const redactUrl = u => {
  try {
    const x = new URL(u);
    for (const [k, v] of [...x.searchParams]) if (SENSITIVE.test(k) && v) x.searchParams.set(k, '<hidden>');
    return x.href;
  } catch {
    return u;
  }
};
const redactBody = b => {
  if (!b) return '';
  const walk = o => (Array.isArray(o) ? o.map(walk) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, SENSITIVE.test(k) && typeof v === 'string' ? '<hidden>' : walk(v)])) : o);
  try {
    return JSON.stringify(walk(JSON.parse(b)));
  } catch {}
  if (/^\s*-{6,}/.test(b)) return `( multipart 表单) ${[...b.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?/g)].map(m => (m[2] !== undefined ? `${m[1]}=<文件 ${m[2]}>` : `${m[1]}=${SENSITIVE.test(m[1]) ? '<hidden>' : ''}`)).join('  ')}`;
  return b
    .split('&')
    .map(kv => {
      const [k, v] = kv.split('=');
      return SENSITIVE.test(decodeURIComponent(k || '')) && v ? `${k}=<hidden>` : kv;
    })
    .join('&');
};
const shape = body => {
  let j;
  try {
    j = JSON.parse(body);
  } catch {
    return `非 JSON ${body.length} 字：${body.slice(0, 80).replace(/\s+/g, ' ')}`;
  }
  const brief = o => {
    if (Array.isArray(o)) return `array(${o.length})${o[0] && typeof o[0] === 'object' ? ` of {${Object.keys(o[0]).slice(0, 14).join(',')}}` : ''}`;
    if (o && typeof o === 'object') return `{${Object.keys(o).slice(0, 14).join(',')}}`;
    return typeof o;
  };
  const d = j && typeof j === 'object' && !Array.isArray(j) && 'data' in j ? j.data : j;
  const inner = d && typeof d === 'object' && !Array.isArray(d) ? Object.entries(d).slice(0, 10).map(([k, v]) => `${k}:${brief(v)}`).join('  ') : '';
  return `code=${j?.code ?? '-'} msg=${j?.message ?? j?.msg ?? ''} data=${brief(d)}${inner ? `\n      data: ${inner}` : ''}`;
};
// 请求头：认证、签名类的只报长度
const describeHeaders = h => {
  const skip = new Set(['cookie', 'user-agent', 'accept', 'accept-language', 'accept-encoding', 'content-type', 'referer', 'origin', 'content-length', 'host', 'connection', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'priority']);
  return Object.entries(h)
    .filter(([k]) => !skip.has(k.toLowerCase()))
    .map(([k, v]) => (SENSITIVE.test(k) ? `${k}(长度 ${String(v).length})` : `${k}=${String(v).slice(0, 80)}`))
    .join('  ');
};

// ---------- 带上已保存的登录态 ----------
let session = null;
try {
  session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
} catch {}
const origin = new URL(SITE.base).origin;
const browser = await launch({ headless: ENV.PROBE_HEADFUL !== '1' });
const context = await newSiteContext(browser);
if (session) {
  const cookies = (session.cookies ?? [])
    .filter(c => c?.name && c?.value && c.domain)
    .map(c => ({
      name: c.name,
      value: c.value,
      secure: SITE.base.startsWith('https'),
      ...(c.expires > 0 ? { expires: c.expires } : {}),
      ...(/^[\d.]+$|^[^./]+$/.test(c.domain.replace(/^\./, '')) ? { url: origin } : { domain: c.domain, path: c.path || '/' }),
    }));
  if (cookies.length) await context.addCookies(cookies).catch(e => console.log(`（登录态里的凭据没带全：${String(e.message).split('\n')[0]}）`));
  if (session.storage && Object.keys(session.storage).length) {
    // 登录信息在浏览器本地存储里的站点：页面一打开就放进去
    await context.addInitScript(({ origin, items }) => {
      try {
        if (location.origin === origin) for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v);
      } catch {}
    }, { origin, items: session.storage });
  }
  console.log(`已带上保存的登录态（${cookies.length} 条凭据${Object.keys(session.storage ?? {}).length ? `、${Object.keys(session.storage).length} 项本地存储` : ''}）`);
} else console.log('还没有保存的登录态：需要登录的站点看到的会是登录页（先运行 node cli.mjs login）');

for (const input of urls) {
  const url = /^https?:\/\//i.test(input) ? input : SITE.base + (input.startsWith('/') ? '' : '/') + input;
  const page = await context.newPage();
  const reqs = new Map();
  const ws = [];
  const want = u => !ENV.PROBE_HOST || u.includes(ENV.PROBE_HOST);
  const t0 = Date.now();
  const at = () => `[${((Date.now() - t0) / 1000).toFixed(1)}s]`;
  // xhr / fetch 是数据请求；document 只留「会提交数据」的（传统表单提交）
  page.on('request', req => {
    if (!want(req.url()) || !/^(https?:|wss?:)/.test(req.url())) return;
    if (!['xhr', 'fetch'].includes(req.resourceType()) && !(req.resourceType() === 'document' && req.method() !== 'GET')) return;
    let post = req.postData();
    if (post == null && !['GET', 'HEAD'].includes(req.method())) post = '(带文件的上传，请求体读不出来)';
    reqs.set(req, { at: Date.now() - t0, method: req.method(), url: redactUrl(req.url()), post: redactBody(post), headers: describeHeaders(req.headers()) });
  });
  page.on('response', async res => {
    const r = reqs.get(res.request());
    if (!r) return;
    r.status = res.status();
    try {
      const t = await res.text();
      r.shape = shape(t);
      r.text = t;
    } catch {
      r.shape = '(返回正文读不到)';
    }
  });
  page.on('websocket', socket => {
    const entry = { url: redactUrl(socket.url()), frames: [] };
    ws.push(entry);
    const maxFrames = Number(ENV.PROBE_FRAMES || 12);
    const push = dir => f => {
      if (entry.frames.length >= maxFrames) return;
      const p = typeof f.payload === 'string' ? f.payload : `<binary ${f.payload.byteLength}B>`;
      entry.frames.push(`${dir} ${redactBody(p).slice(0, 260)}`);
    };
    socket.on('framesent', push('→'));
    socket.on('framereceived', push('←'));
  });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    console.log(`\n页面没有打开：${String(e.message).split('\n')[0]}`);
    await page.close();
    continue;
  }
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(Number(ENV.PROBE_WAIT_MS || 2500));
  if (ENV.PROBE_DOM) {
    const info = await page.evaluate(sel => {
      const els = [...document.querySelectorAll(sel)];
      return { n: els.length, sample: els.slice(0, 5).map(e => (e.innerText || e.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80)) };
    }, ENV.PROBE_DOM).catch(e => ({ n: `读取失败 ${String(e.message).slice(0, 80)}` }));
    console.log(`\n[页面上] ${ENV.PROBE_DOM} → ${JSON.stringify(info)}`);
  }
  if (ENV.PROBE_CLICK) {
    try {
      await page.locator(ENV.PROBE_CLICK).first().click({ timeout: 8000 });
      console.log(`${at()} 已点击 ${ENV.PROBE_CLICK}`);
    } catch (e) {
      console.log(`${at()} 点击 ${ENV.PROBE_CLICK} 没点成：${String(e.message).split('\n')[0].slice(0, 160)}`);
    }
    await page.waitForTimeout(Number(ENV.PROBE_CLICK_WAIT_MS || 3000));
  }

  const title = await page.title().catch(() => '');
  const landed = page.url();
  console.log(`\n================ 《${title}》 ${redactUrl(landed)}`);
  if (new URL(landed).origin !== origin) console.log('（页面离开了站点，多半是被送去登录了）');
  const list = [...reqs.entries()].sort((a, b) => a[1].at - b[1].at);
  const noise = /\/(matomo|datakit|sentry|collect|beacon|report)\b|google-analytics|baidu\.com\/hm/i;
  let shown = 0;
  for (const [, r] of list) {
    if (noise.test(r.url)) continue;
    if (++shown > 60) {
      console.log('（请求太多，后面的不列了：用 PROBE_HOST 只看一部分）');
      break;
    }
    const writes = !['GET', 'HEAD', 'OPTIONS'].includes(r.method);
    console.log(`\n[${(r.at / 1000).toFixed(1)}s] ${writes ? '✎ ' : ''}${r.method} ${r.url}`);
    if (FULL && r.headers) console.log(`  头: ${r.headers}`);
    if (r.post) console.log(`  提交的内容: ${FULL ? r.post.slice(0, 1600) : r.post.slice(0, 420)}`);
    console.log(`  → ${r.status ?? '?'} ${r.shape ?? ''}`);
    if (FULL && r.text && !/^\s*</.test(r.text)) console.log(`  返回开头: ${redactBody(r.text).slice(0, 1800)}`);
  }
  if (!shown) console.log('（没有抓到数据请求：页面内容可能是服务端直出的，用 node cli.mjs get <路径> 直接看页面文字，或 node cli.mjs get <路径> --html 看原文）');
  for (const w of ws) {
    console.log(`\n实时连接 ${w.url}`);
    for (const f of w.frames) console.log(`  ${f}`);
  }
  await page.close();
}
await browser.close();
