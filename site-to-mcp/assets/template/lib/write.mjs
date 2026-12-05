// 写操作（提交、修改、删除、上传）：只走登记过的接口、自动带防伪令牌、网络中断不盲目重发、每次留一条记录
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { AUDIT_FILE, SITE } from './config.mjs';
import { ApiError, AuthRequiredError, cookieValue, envelopeState, fetchPage, parseJson } from './http.mjs';

// 字段名像密码、令牌的，值不写进操作记录。范围收着定：「ticket」（工单）这类业务字段名不能误伤
const SENSITIVE = /pass(word|wd)?|secret|token|csrf|xsrf|signature|cookie|authorization|credential|api[_-]?key|app[_-]?key|access[_-]?key|(^|_)key$|^sid$|jsessionid/i;
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', pdf: 'application/pdf', zip: 'application/zip',
  txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** 这一步写操作要发的请求从登记表来：方法、路径以登记为准，调用方改不了。路径里的 {id} 这类占位用 params 填 */
const endpointOf = (key, params) => {
  const w = SITE.writes?.[key];
  if (!w) throw new ApiError(`「${key}」没有在站点设定的 writes 里登记：写操作只走登记过的接口`);
  const path = String(w.path).replace(/\{(\w+)\}/g, (_, k) => {
    if (params?.[k] == null || params[k] === '') throw new ApiError(`${w.confirm ?? key}：缺少路径里的 ${k}`);
    return encodeURIComponent(String(params[k]));
  });
  return { ...w, path };
};

const pick = (obj, dotted) => String(dotted ?? '').split('.').filter(Boolean).reduce((o, k) => (o == null ? o : o[k]), obj);
const tryJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const oneLine = s => String(s ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/** 防伪令牌（站点要求时才有）：从 cookie、页面的 meta 或一个接口里现取 */
export async function csrfToken() {
  const c = SITE.csrf;
  if (!c) return '';
  let token = '';
  if (c.from === 'cookie') token = cookieValue(c.name);
  else if (c.from === 'meta') {
    const r = await fetchPage(c.page);
    token = cheerio.load(await r.text())(`meta[name="${c.name || 'csrf-token'}"]`).attr('content') || '';
  } else if (c.from === 'json') {
    const r = await fetchPage(c.path);
    token = String(pick(parseJson(await r.text(), r.status), c.pick) ?? '');
  }
  if (!token) throw new ApiError(`没拿到防伪令牌（${c.from}）：站点可能改了做法，用 tools/probe.mjs 重新看一眼页面是怎么带令牌的`);
  return token;
}
const csrfParts = async () => {
  const t = await csrfToken();
  return { headers: SITE.csrf.header ? { [SITE.csrf.header]: t } : {}, field: SITE.csrf.field ? { [SITE.csrf.field]: t } : {} };
};

// 值里像密码、令牌的一律不记；长文本截断
const redact = o => {
  if (!o || typeof o !== 'object') return o;
  return Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, SENSITIVE.test(k) && typeof v === 'string' ? '<hidden>' : typeof v === 'string' ? v.slice(0, 300) : redact(v)])
  );
};

/** 操作记录：什么时候对哪个接口做了什么、结果如何（一行一条，追加在程序目录的 audit.log）；值里像密码、令牌的不记 */
export function audit(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify({ at: new Date().toISOString(), site: SITE.prefix, ...entry, params: redact(entry.params), content: redact(entry.content) })}\n`);
  } catch {}
}

/** 写操作先给人看的那份预览：还没有提交，把要做的事和将提交的内容原样列出 */
export function previewOf(what, payload) {
  return [
    '⚠ 这是预览，还没有提交。',
    `将要做的事：${what}`,
    '',
    '将提交的内容：',
    JSON.stringify(redact(payload), null, 2).slice(0, 8000),
    '',
    '把这份预览给用户看过、得到同意后，带上 confirm=true 再调用一次才会真正提交。',
  ].join('\n');
}

/**
 * 发一个写请求然后收尾。与只读请求的差别：
 * ① 方法和路径以登记为准 ② 网络中途断开不重发（请求可能已经到了站点）③ 自动带防伪令牌 ④ 留一条操作记录 ⑤ 不跟跳转
 * 返回 {status, url, location, text, json}；没登录抛 AuthRequiredError（这时站点还没处理这次请求，重新登录后再提交是安全的）。
 */
async function perform(key, build, { params, content }) {
  const w = endpointOf(key, params);
  const method = w.method ?? 'POST';
  const entry = { key, method, path: w.path, params, content }; // params：路径里的参数；content：提交了什么（写进操作记录）
  let r;
  try {
    const req = await build(); // 在这里出错（比如取不到防伪令牌）时请求还没发出
    // 状态码先不判：有的站点防伪令牌不对也回 403，要看返回里的原话才分得清
    r = await fetchPage(w.path, { ...req, maxRedirects: 0, retry: false, raw: true, skipAuthStatus: true });
  } catch (e) {
    const unknown = !!e.transient;
    audit({ ...entry, outcome: unknown ? 'unknown' : 'failed', error: e.message });
    if (unknown) throw new ApiError(`${w.confirm ?? key}：请求发出后网络中断，站点有没有收到不确定。先用查询工具核对结果，确认没有生效再重试（${e.message}）`);
    throw e;
  }
  const text = await r.text();
  const json = tryJson(text);
  const state = json ? envelopeState(json) : 'none';
  const base = { status: r.status, url: r.url, location: r.headers.get('location') || '', text, json };
  // 先看信封再说状态码：有的站点防伪令牌不对也回 403，信封里才说得清
  if (state === 'auth') {
    audit({ ...entry, outcome: 'failed', status: r.status, error: '没登录' });
    throw new AuthRequiredError(`提交时发现${SITE.name}已退出登录（站点还没处理这次请求）：重新登录后再提交`);
  }
  if (state === 'error') {
    const msg = json?.message ?? json?.msg ?? `接口返回 code=${json?.code}`;
    audit({ ...entry, outcome: 'failed', status: r.status, error: String(msg).slice(0, 200) });
    throw new ApiError(`${SITE.name}拒绝了这次操作：${msg}`);
  }
  if (SITE.authStatus.includes(r.status)) {
    audit({ ...entry, outcome: 'failed', status: r.status, error: '没登录' });
    throw new AuthRequiredError(`提交时发现${SITE.name}已退出登录（站点还没处理这次请求）：重新登录后再提交`);
  }
  if (r.status >= 400) {
    audit({ ...entry, outcome: 'failed', status: r.status, error: oneLine(text).slice(0, 200) });
    throw new ApiError(`${SITE.name}没有接受这次操作（HTTP ${r.status}）${oneLine(text).slice(0, 120)}`);
  }
  audit({ ...entry, outcome: 'ok', status: r.status });
  return base;
}

const withCsrf = async (w, { json, form, headers }) => {
  const parts = SITE.csrf && w.csrf !== false ? await csrfParts() : { headers: {}, field: {} };
  return {
    json: json === undefined ? undefined : { ...parts.field, ...json },
    form: form === undefined ? undefined : { ...parts.field, ...form },
    headers: { ...parts.headers, ...headers },
  };
};

/**
 * 提交、修改或删除：key 是 writes 里的登记名。json / form / body 三选一（json 与 form 会自动并入防伪令牌字段）。
 */
export async function writeRequest(key, { query, json, form, body, headers = {}, timeoutMs = 20000, params = {} } = {}) {
  const w = endpointOf(key, params);
  const content = json !== undefined ? { json } : form !== undefined ? { form } : body !== undefined ? { body: String(body).slice(0, 300) } : {};
  return perform(
    key,
    async () => ({ method: w.method ?? 'POST', params: query, body, timeoutMs, ...(await withCsrf(w, { json, form, headers })) }),
    { params, content }
  );
}

/**
 * 上传一个文件：登记里用 fileField 指明文件放在哪个字段（默认 file）；fields 是随文件一起提交的其他字段。
 */
export async function upload(key, { file, filename, fields = {}, headers = {}, timeoutMs = 120000, params = {} } = {}) {
  const w = endpointOf(key, params);
  if (!file || !fs.existsSync(file)) throw new ApiError(`找不到要上传的文件：${file}`);
  return perform(
    key,
    async () => {
      const { field = {}, headers: hs = {} } = SITE.csrf && w.csrf !== false ? await csrfParts() : {};
      const fd = new FormData();
      for (const [k, v] of Object.entries({ ...field, ...fields })) if (v !== undefined && v !== null) fd.append(k, String(v));
      const name = filename || path.basename(file);
      const type = MIME[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
      fd.append(w.fileField ?? 'file', new Blob([fs.readFileSync(file)], { type }), name);
      return { method: w.method ?? 'POST', formData: fd, headers: { ...hs, ...headers }, timeoutMs };
    },
    { params, content: { file: filename || path.basename(file), fields } }
  );
}
