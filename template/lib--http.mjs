// 带登录态的请求：cookie 管理、站内重定向、没登录的识别、接口信封、登录失效自动重登
import { SITE, BASE_HEADERS, hostAllowed } from './config.mjs';

export class AuthRequiredError extends Error {
  constructor(msg = `${SITE.name}未登录或登录已过期`) {
    super(msg);
    this.name = 'AuthRequiredError';
  }
}

export class ApiError extends Error {
  constructor(msg, code) {
    super(msg);
    this.name = 'ApiError';
    this.code = code;
  }
}

// ---------- Cookie Jar（凭据可能分布在站点、门户、单点登录几个域上；按 RFC 6265 的域、路径、Secure、过期规则发送）----------
const jar = new Map(); // "domain|path|name" -> cookie
let jarChanged = null;
/** 凭据有变化时通知（auth 模块据此把滚动刷新的凭据落盘） */
export function setJarChangeHook(fn) {
  jarChanged = fn;
}
const touched = () => jarChanged?.();

// 统一成 {name, value, domain, hostOnly, path, secure, expires}：浏览器导出的 domain 带前导点表示「含子域」，不带表示只认这台主机
const normalize = c => {
  const raw = String(c.domain ?? '');
  const hostOnly = c.hostOnly ?? !raw.startsWith('.');
  return { name: c.name, value: String(c.value), domain: raw.replace(/^\./, '').toLowerCase(), hostOnly, path: c.path || '/', secure: !!c.secure, httpOnly: c.httpOnly !== false, expires: Number(c.expires) > 0 ? Number(c.expires) : -1 };
};
const keyOf = c => `${c.domain}|${c.path}|${c.name}`;

export function loadCookies(list) {
  jar.clear();
  for (const c of list ?? []) if (c?.name) jar.set(keyOf(normalize(c)), normalize(c));
}

/** 往现有凭据里并入一批（比如浏览器里刚拿到的），不清空已有的 */
export function addCookies(list) {
  for (const c of list ?? []) {
    if (c?.name && c?.value) {
      const n = normalize(c);
      jar.set(keyOf(n), n);
    }
  }
}

export function dumpCookies() {
  return [...jar.values()];
}

const expired = c => c.expires > 0 && c.expires <= Date.now() / 1000;
const domainMatch = (host, c) => (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith('.' + c.domain));
const pathMatch = (reqPath, cookiePath) => reqPath === cookiePath || (reqPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/'));

/** 给一个请求拼 Cookie 头。传 URL 时按域、路径、Secure 全量判断；只传主机名时按域判断（路径当作 /） */
export function cookieHeader(target) {
  const u = typeof target === 'string' ? null : target;
  const host = String(u ? u.hostname : target).toLowerCase();
  const reqPath = u?.pathname || '/';
  const https = u ? u.protocol === 'https:' : true;
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host);
  const parts = [];
  for (const [k, c] of jar) {
    if (expired(c)) {
      jar.delete(k);
      continue;
    }
    if (!domainMatch(host, c)) continue;
    if (u && !pathMatch(reqPath, c.path)) continue;
    if (c.secure && !https && !loopback) continue;
    parts.push(`${c.name}=${c.value}`);
  }
  return parts.join('; ');
}

/** 按名字取一条凭据的值（防伪令牌常放在某条 cookie 里） */
export function cookieValue(name) {
  return [...jar.values()].find(c => c.name === name)?.value ?? '';
}

// Set-Cookie 里的过期时间：没有=会话级（-1），否则是到期时刻（秒）；Max-Age 优先于 Expires
function expiresAt(attrs) {
  const maxAge = attrs.map(a => a.trim()).find(a => /^max-age=/i.test(a));
  if (maxAge) {
    const n = Number(maxAge.split('=')[1]);
    return Number.isFinite(n) ? (n <= 0 ? 0 : Date.now() / 1000 + n) : -1;
  }
  const exp = attrs.map(a => a.trim()).find(a => /^expires=/i.test(a));
  if (exp) {
    const t = Date.parse(exp.slice(exp.indexOf('=') + 1).trim());
    return Number.isFinite(t) ? t / 1000 : -1;
  }
  return -1;
}

// 没写 Path 时的默认路径：请求路径去掉最后一段（RFC 6265 5.1.4）
const defaultPath = p => {
  if (!p || !p.startsWith('/') || p.lastIndexOf('/') === 0) return '/';
  return p.slice(0, p.lastIndexOf('/'));
};

/** 收下响应里的 Set-Cookie。url 是发出这个请求的地址（URL 或主机名） */
export function collectCookies(url, res) {
  const u = typeof url === 'string' ? new URL(`https://${url}/`) : url;
  const host = u.hostname.toLowerCase();
  const list = res.headers.getSetCookie?.() ?? [];
  let changed = false;
  for (const line of list) {
    const [pair, ...rest] = line.split(';');
    const attrs = rest.map(a => a.trim());
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const dAttr = attrs.find(a => /^domain=/i.test(a));
    const dValue = dAttr ? dAttr.slice(dAttr.indexOf('=') + 1).trim().replace(/^\./, '').toLowerCase() : '';
    // 站点只能给自己和上级域设凭据：给不相干的域设的，浏览器也不收
    if (dValue && host !== dValue && !host.endsWith('.' + dValue)) continue;
    const pAttr = attrs.find(a => /^path=/i.test(a));
    const pValue = pAttr ? pAttr.slice(pAttr.indexOf('=') + 1).trim() : '';
    const c = {
      name: pair.slice(0, i).trim(),
      value: pair.slice(i + 1).trim(),
      domain: dValue || host,
      hostOnly: !dValue,
      path: pValue.startsWith('/') ? pValue : defaultPath(u.pathname),
      secure: attrs.some(a => /^secure$/i.test(a)),
      httpOnly: attrs.some(a => /^httponly$/i.test(a)),
      expires: -1,
    };
    // 过去的时间或 Max-Age=0 是「删掉这条凭据」的指令，照做：留着的话之后会被带回去，站点行为就乱了
    const exp = expiresAt(attrs);
    if (exp !== -1 && exp <= Date.now() / 1000) {
      if (jar.delete(keyOf(c))) changed = true;
      continue;
    }
    c.expires = exp > 0 ? exp : -1;
    const old = jar.get(keyOf(c));
    if (!old || old.value !== c.value || old.expires !== c.expires) changed = true;
    jar.set(keyOf(c), c);
  }
  if (changed) touched();
}

// ---------- 浏览器本地存储里的登录信息（登录信息不放在 cookie 里的站点）----------
const storage = new Map();
export function loadStorage(items) {
  storage.clear();
  setStorage(items);
}
export function setStorage(items) {
  for (const k of SITE.storageAuth?.keys ?? []) if (items?.[k] != null) storage.set(k, String(items[k]));
}
export const dumpStorage = () => Object.fromEntries(storage);
export const hasSession = () => jar.size > 0 || storage.size > 0;
export const storageHeaders = () => (storage.size && SITE.storageAuth ? SITE.storageAuth.headers(dumpStorage()) : {});

// ---------- 请求 ----------
/** 站内地址：以 / 开头的按站点根地址补全，完整的原样用；站外地址不放过 */
export function toUrl(p) {
  const u = new URL(/^https?:\/\//i.test(p) ? p : SITE.base + (p.startsWith('/') ? '' : '/') + p);
  if (!hostAllowed(u.host)) throw new ApiError(`只能访问${SITE.name}站内的地址（${SITE.hosts.join('、')}），收到：${u.host}`);
  return u;
}
/** 拼一个给人点开的站内地址 */
export const siteUrl = p => toUrl(p).href;

// ---------- 只读的边界 ----------
// 不少老系统用 GET 做删除、审批、退出（/ticket/delete?id=1、/flow.do?action=approve）。通用工具只发 GET 还不够：
// 地址里出现这些动作词的默认不发，确认它只读之后把路径登记进 getAllow 才放行
export const GET_DENY_WORDS = [
  'delete', 'del', 'remove', 'destroy', 'drop', 'erase', 'purge', 'truncate',
  'approve', 'reject', 'agree', 'submit', 'commit', 'publish', 'unpublish', 'revoke', 'cancel', 'withdraw', 'rollback',
  'logout', 'logoff', 'signout', 'expire', 'reset', 'kick', 'ban', 'disable',
  'transfer', 'pay', 'refund', 'save', 'update', 'modify', 'insert', 'create', 'add', 'upload', 'import',
  'exec', 'execute', 'restart', 'reboot', 'shutdown', 'kill', 'close', 'reopen',
];
const ACTION_KEYS = /^(action|act|op|oper|operate|operation|cmd|command|do|method)$/i;
// 静态文件（文档页、附件、图片）的地址里出现这些词只是名字，不是动作
const STATIC_FILE = /\.(html?|md|txt|pdf|docx?|xlsx?|pptx?|csv|zip|rar|7z|png|jpe?g|gif|webp|svg|css|js|json|xml)$/i;
// 把路径和动作参数拆成词：按非字母数字切开，再切驼峰（deleteTicket → delete ticket）
const words = s =>
  String(s ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const listed = (list, pathname) => (list ?? []).some(x => (x instanceof RegExp ? x.test(pathname) : String(x) === pathname));

/**
 * 通用工具（取页面、列链接、下载、看图）发 GET 之前的检查：地址看起来会改数据就拒绝。
 * 站点设定 readPaths 有值时是严格模式：只放行登记过的路径。返回 URL。
 */
export function assertReadOnly(p) {
  const u = toUrl(p);
  const rel = SITE.base && u.href.startsWith(SITE.base) ? u.pathname.slice(new URL(SITE.base).pathname.replace(/\/$/, '').length) || '/' : u.pathname;
  if (Array.isArray(SITE.readPaths) && SITE.readPaths.length) {
    if (!listed(SITE.readPaths, u.pathname) && !listed(SITE.readPaths, rel)) throw new ApiError(`严格只读模式：${rel} 不在站点设定的 readPaths 里。确认它只读之后登记进去`);
    return u;
  }
  // 不用登录的站点：GET 改不了「你的」数据，不拦
  if (SITE.noLogin || listed(SITE.getAllow, u.pathname) || listed(SITE.getAllow, rel)) return u;
  const deny = new Set(SITE.getDenyWords ?? GET_DENY_WORDS);
  const pathWords = STATIC_FILE.test(rel) ? [] : words(rel);
  const hit = pathWords.find(w => deny.has(w)) ?? [...u.searchParams].filter(([k]) => ACTION_KEYS.test(k)).flatMap(([, v]) => words(v)).find(w => deny.has(w));
  if (hit) {
    throw new ApiError(
      `这个地址里有「${hit}」，看起来会改动站点数据，通用工具不发（${rel}${u.search}）。` +
        `要是确认它只读（比如只是打开一个编辑页），把路径登记进站点设定的 getAllow；会改数据的操作做成站点专用的写工具（写法见 lib/site.mjs）`
    );
  }
  return u;
}

// 换网络后连接池里的旧连接已死，或偶发的连接被重置：只读请求换新连接重试一次即可恢复；写请求不能盲目重发
const TRANSIENT = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const isTransient = e => TRANSIENT.has(e?.cause?.code) || TRANSIENT.has(e?.code);
// 校验不过站点证书：内网系统常用单位自己签发或内部机构签发的证书，Node 默认只认公共机构签发的
const TLS = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']);

export async function fetchRetry(url, { timeoutMs, retry = true, ...init }) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (isTransient(e) && retry) return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    // Node 的网络层错误只有一句 fetch failed，真正原因在 cause 里（断网、域名解析、代理、证书）
    const c = e?.cause ?? e;
    const timedOut = c?.name === 'TimeoutError' || e?.name === 'TimeoutError';
    if (TLS.has(c?.code)) {
      throw new ApiError(
        `校验不了${SITE.name}的证书（${c.code}），多半是内部签发或自己签发的证书。办法：在站点设定的 env 里加一条，让 Node 信任这台电脑系统里已装的证书（NODE_USE_SYSTEM_CA: '1'，需要 Node 22.19 或 24.6 以上），或者指向单位的根证书文件（NODE_EXTRA_CA_CERTS: 'C:/证书/根证书.pem'，哪个版本都行）。不要关闭证书校验`,
        c.code
      );
    }
    const err = new ApiError(timedOut ? `${SITE.name} ${timeoutMs / 1000} 秒内没有响应` : `连接${SITE.name}失败：${c?.code ?? ''} ${c?.message ?? e.message}`.replace(/\s+/g, ' '), c?.code);
    err.transient = true; // 请求有没有到站点不确定：写操作遇到时不能直接重发
    throw err;
  }
}

/**
 * 请求签名：站点要求每个请求带前端现算的签名头（时间戳 + sign 这类）时，站点设定里写 sign 函数，这里统一调用。
 * 下载、看图也走这里。签名函数出错时把原因报清楚，不发一个注定被拒的请求
 */
export async function signHeaders({ method = 'GET', url, headers = {}, body }) {
  if (typeof SITE.sign !== 'function') return {};
  try {
    return (await SITE.sign({ method, url, headers, body })) ?? {};
  } catch (e) {
    throw new ApiError(`站点设定里的请求签名（sign）出错了：${e?.message ?? e}`);
  }
}

const REDIRECTS = [301, 302, 303, 307, 308];
/** 这个地址是不是「没登录才会被送去的地方」：登录页，或站点前面的身份门户 */
const isLoginPlace = u => (!!SITE.portal && u.origin === new URL(SITE.portal).origin) || SITE.loginUrl.test(u.href);

// 403 的返回里如果带着一句不像登录问题的话（「没有权限」「防伪令牌无效」），把这句原话取出来；取不出返回空串（当登录失效处理）
async function refusalMessage(res) {
  let j;
  try {
    j = JSON.parse(await res.text());
  } catch {
    return '';
  }
  if (Number(j?.code ?? j?.status) === 401 || Number(j?.code ?? j?.status) === 403) return ''; // 信封自己就说这是登录或权限问题
  const msg = [j?.message, j?.msg, j?.error, typeof j === 'string' ? j : ''].find(v => typeof v === 'string' && v.trim());
  if (!msg || SITE.authMessage.test(msg)) return '';
  return msg.replace(/\s+/g, ' ').slice(0, 120);
}

async function send(url, opts, maxRedirects) {
  let current = url;
  for (let left = maxRedirects; left >= 0; left--) {
    const headers = { ...BASE_HEADERS, ...storageHeaders(), Referer: SITE.base + '/', ...opts.headers };
    const cookie = cookieHeader(current);
    if (cookie) headers.Cookie = cookie;
    const init = { method: opts.method, headers, redirect: 'manual' };
    if (opts.formData) init.body = opts.formData; // multipart 由运行时自己定分隔符，不能手写 Content-Type
    else if (opts.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      init.body = new URLSearchParams(opts.form).toString();
    } else if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined && opts.body !== null) init.body = String(opts.body);
    Object.assign(headers, await signHeaders({ method: opts.method, url: current, headers, body: init.body }));
    const res = await fetchRetry(current, { ...init, timeoutMs: opts.timeoutMs, retry: opts.retry });
    collectCookies(current, res);
    if (SITE.authStatus.includes(res.status) && !opts.skipAuthStatus) {
      // 403 不一定是没登录：不少站点也用它说「没有权限」「防伪令牌不对」。返回的是数据、原话又不像登录问题的，
      // 按站点的拒绝报，不去触发重登；其余情况（401、没有可读原话的 403、原话就是登录问题的）一律算登录失效
      let refusal = '';
      if (res.status === 403) refusal = await refusalMessage(res);
      if (refusal) throw new ApiError(`${SITE.name}拒绝了这次请求（HTTP 403）：${refusal}`, 403);
      await res.body?.cancel().catch(() => {}); // 正文可能刚被读过，这时 cancel 会报「流被占用」，忽略即可
      throw new AuthRequiredError(`${SITE.name}返回了 ${res.status}，登录态不可用`);
    }
    const loc = res.headers.get('location');
    if (REDIRECTS.includes(res.status) && loc) {
      const next = new URL(loc, current);
      if (!hostAllowed(next.host)) {
        await res.body?.cancel();
        if (isLoginPlace(next)) throw new AuthRequiredError(`被弹到了登录页（${next.host}）`);
        throw new ApiError(`跳转到了站外的地址，已停止：${next.host}`);
      }
      if (left > 0) {
        await res.body?.cancel();
        current = next;
        continue;
      }
    }
    return { res, url: current };
  }
  throw new ApiError('重定向次数过多');
}

/**
 * 取页面或文件：返回 {status, headers, url, text(), bytes()}。
 * method/form/json/body 按需给；raw=true 用于附件和图片（不按登录地址判断，交给调用方）。
 */
export async function fetchPage(p, { method = 'GET', params, form, json, body, formData, headers = {}, maxRedirects = 3, timeoutMs = 12000, retry = true, raw = false, skipAuthStatus = false } = {}) {
  const url = toUrl(p);
  if (params) for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const { res, url: final } = await send(url, { method, form, json, body, formData, headers, timeoutMs, retry, skipAuthStatus }, maxRedirects);
  if (!raw && isLoginPlace(final)) {
    await res.body?.cancel();
    throw new AuthRequiredError(`被弹到了登录页（${final.host}${final.pathname}）`);
  }
  // 读正文阶段同样受上面的时限约束，超时要报成一句能看懂的话
  const read = async fn => {
    try {
      return await fn();
    } catch (e) {
      throw new ApiError(e?.name === 'TimeoutError' ? `${SITE.name} ${timeoutMs / 1000} 秒内没有返回完整内容，请稍后重试` : `读取${SITE.name}返回内容失败：${e?.message ?? e}`);
    }
  };
  return {
    status: res.status,
    headers: res.headers,
    url: final,
    text: () => read(() => res.text()),
    bytes: () => read(() => res.arrayBuffer().then(Buffer.from)),
  };
}

/**
 * 把接口返回的文本解析成 JSON。响应里偶尔会在 JSON 前面带一段脚本；登录失效时有的站点不报错，
 * 而是返回 200 加一个登录页（类型头还标成 json），所以遇到网页要认出来。
 */
export function parseJson(text, status = 200) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    try {
      j = JSON.parse(String(text).replace(/^(?:\s*<script[^>]*>[\s\S]*?<\/script>)+/, ''));
    } catch {
      const head = String(text).slice(0, 160).replace(/\s+/g, ' ');
      const looksLoginPage = /<title>[^<]*(登录|login|sign in|403 forbidden|unauthori[sz]ed)/i.test(head);
      if (looksLoginPage) throw new AuthRequiredError(`${SITE.name}返回的是网页而不是数据，多半是登录已失效`);
      throw new ApiError(`接口没有返回数据 (HTTP ${status})：${head.slice(0, 120)}`, status);
    }
  }
  return j;
}

/** 接口信封的状态：ok=成功；auth=没登录；error=别的失败；none=没有信封（直接给数据） */
export function envelopeState(j) {
  if (SITE.envelope) return SITE.envelope(j);
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.code == null || j.code === '') return 'none';
  if (SITE.okCodes.includes(Number(j.code))) return 'ok';
  return SITE.authMessage.test(String(j.message ?? j.msg ?? '')) ? 'auth' : 'error';
}

/** 解包信封：成功返回 data（没有 data 就返回整体），没登录抛 AuthRequiredError，别的失败抛 ApiError */
export function unwrap(j) {
  const state = envelopeState(j);
  if (state === 'auth') throw new AuthRequiredError();
  if (state === 'error') throw new ApiError(j?.message ?? j?.msg ?? `接口返回 code=${j?.code}`, j?.code);
  return j?.data ?? j;
}

/** 调用数据接口，返回 JSON（信封未解包） */
export async function api(p, { headers, ...opts } = {}) {
  const r = await fetchPage(p, { ...opts, headers: { Accept: 'application/json, text/javascript, */*; q=0.01', ...headers } });
  return parseJson(await r.text(), r.status);
}

// ---------- 登录失效自动重登（只读请求用）----------
let reloginHook = null;
export function setReloginHook(fn) {
  reloginHook = fn;
}

export async function withRelogin(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AuthRequiredError && reloginHook) {
      // 登不上时钩子会抛出带原因的错误，原样交给调用方
      const me = await reloginHook();
      if (me) return fn();
    }
    throw e;
  }
}

/** 带自动重登的接口调用，返回信封里的 data（没有 data 就返回整体）；没登录、被拒绝都会报错 */
export const apiAuth = async (p, opts) => unwrap(await withRelogin(() => api(p, opts)));
export const fetchPageAuth = (p, opts) => withRelogin(() => fetchPage(p, opts));
