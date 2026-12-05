// 下载站内的附件：只在允许的主机里跟跳转，按响应头取文件名，同名同大小的直接复用
import fs from 'node:fs';
import path from 'node:path';
import { BASE_HEADERS, DEFAULT_DOWNLOAD_DIR, SITE, hostAllowed, safeName } from './config.mjs';
import { ApiError, AuthRequiredError, cookieHeader, fetchRetry, signHeaders, storageHeaders, toUrl } from './http.mjs';

const REDIRECTS = [301, 302, 303, 307, 308];

/** 从响应头取文件名：支持 filename*=UTF-8''… 与普通 filename="…" */
export function filenameFromHeaders(headers, fallback = 'file') {
  const cd = headers.get('content-disposition') || '';
  const star = cd.match(/filename\*\s*=\s*(?:[\w-]+'')?([^;]+)/i);
  if (star) {
    try {
      const n = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
      if (n) return n;
    } catch {}
  }
  const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (plain) {
    const raw = plain[1].trim();
    // 个别站点文件名是未编码的 UTF-8 字节，被按单字节解码后变成乱码，转回去再解一次
    const fixed = Buffer.from(raw, 'latin1').toString('utf8');
    return /�/.test(fixed) ? raw : fixed;
  }
  return fallback;
}

/** 保存目录必须是绝对路径：盘符相对路径（如 D:Download）会静默落到别处 */
export function assertAbsoluteDir(dir) {
  if (!/^[A-Za-z]:[\\/]|^\\\\[^\\]|^\//.test(dir)) throw new ApiError(`保存目录必须是绝对路径（如 D:\\Download\\${SITE.name}），收到：${dir}`);
  return dir;
}

/** 是不是网页：下载接口在登录失效时常常不报错，而是返回一个登录页（类型头有时还标错） */
const looksHtml = (type, head) => /text\/html/i.test(type) || /^<!doctype html|^<html/i.test(head.toString('latin1').trimStart().slice(0, 64));

/**
 * 流式下载站内的文件到目录，返回 {file, bytes, dir, reused}。
 * url 是站内地址；跟站内跳转，站外一律不跟。
 */
export async function downloadTo(url, { dir = DEFAULT_DOWNLOAD_DIR, fallbackName = '', maxBytes = 4 * 1024 ** 3 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  let current = toUrl(url); // 相对路径拼在站点根地址下面（系统挂在子路径下时也对），站外地址在这里就被拒
  let res;
  for (let hops = 0; ; hops++) {
    if (!hostAllowed(current.host)) throw new ApiError(`附件跳转到了站外的地址，已停止：${current.host}`);
    if (hops > 5) throw new ApiError('附件下载重定向次数过多');
    const headers = { ...BASE_HEADERS, ...storageHeaders(), Cookie: cookieHeader(current), Referer: SITE.base + '/' };
    Object.assign(headers, await signHeaders({ method: 'GET', url: current, headers }));
    res = await fetchRetry(current, { timeoutMs: 10 * 60 * 1000, headers, redirect: 'manual' });
    if (REDIRECTS.includes(res.status) && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current);
      continue;
    }
    break;
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new AuthRequiredError();
  }
  const type = res.headers.get('content-type') || '';
  const expected = Number(res.headers.get('content-length')) || null;
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    throw new ApiError(`附件不存在或无权下载（HTTP ${res.status}）${text ? `：${text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 80)}` : ''}`, res.status);
  }
  if (expected && expected > maxBytes) {
    await res.body?.cancel();
    throw new ApiError(`文件过大（${(expected / 1024 ** 3).toFixed(2)} GB），超过单次下载上限`);
  }

  // 文件名：先看调用方指定的，再看响应头；都没有就用地址最后一段（接口地址最后一段是程序名，不算）
  let fromUrl = '';
  try {
    const last = decodeURIComponent(current.pathname.split('/').pop() || '');
    if (/\.\w{1,8}$/.test(last) && !/\.(php\d?|asp|aspx|jsp|cgi|do|action)$/i.test(last)) fromUrl = last;
  } catch {}
  const name = safeName(filenameFromHeaders(res.headers, fallbackName || fromUrl));
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let file = path.join(dir, name);
  // 同名且同大小视为已下过，直接复用；否则另起序号，不覆盖已有文件
  for (let i = 1; fs.existsSync(file); i++) {
    const same = expected && fs.statSync(file).size === expected;
    if (same) {
      await res.body?.cancel();
      return { file, bytes: expected, dir, reused: true };
    }
    file = path.join(dir, `${stem} (${i})${ext}`);
  }

  const part = `${file}.part`;
  const out = fs.createWriteStream(part);
  const reader = res.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      // 文件开头看着是网页的，多半是登录页而不是文件：不留给调用方一个假的「下载成功」
      if (bytes === 0 && !/\.html?$/i.test(ext) && looksHtml(type, buf)) throw new AuthRequiredError('下载接口返回的是网页而不是文件，多半是登录已失效');
      bytes += buf.byteLength;
      if (bytes > maxBytes) throw new ApiError('文件超过单次下载上限');
      if (!out.write(buf)) await new Promise(r => out.once('drain', r));
    }
    await new Promise((r, j) => out.end(err => (err ? j(err) : r())));
    // 长度只认响应头给的；站点页面上写的「大小」可能是显示值，别拿来校验（对不上会误删下好的文件）
    if (expected && bytes !== expected) throw new ApiError(`下载不完整（${bytes}/${expected} 字节）`);
    fs.renameSync(part, file);
  } catch (e) {
    out.destroy();
    await reader.cancel().catch(() => {});
    fs.rmSync(part, { force: true });
    throw e;
  }
  return { file, bytes, dir, reused: false };
}
