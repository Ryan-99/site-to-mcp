// 取站内的一张图片给模型看：按文件头认类型（站点的图片接口常把类型标错），不是图片的立即停
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BASE_HEADERS, SITE, hostAllowed } from './config.mjs';
import { ApiError, cookieHeader, fetchRetry, signHeaders, storageHeaders, toUrl } from './http.mjs';

// 一次最多取的图片大小；超过的多半是扫描件大图，交给下载工具落盘后再看
const MAX_BYTES = 8 * 1024 * 1024;
// 能直接交给模型看的单张上限：常见模型接口对单张图片的限制约 5 MB（base64 之后），原始大小留在 3.7 MB 以内
export const INLINE_MAX_BYTES = 3.7 * 1024 * 1024;
// 一次调用里所有图片加起来最多交给模型多少（原始字节）：超出的只给本机路径，免得把对话撑爆
export const IMAGE_BUDGET = Number(process.env.MCP_IMAGE_BUDGET) || SITE.imageBudget || 6 * 1024 * 1024;

const sniff = buf => {
  if (buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return '';
};

/**
 * 取站内的一张图片，返回 {base64, mimeType, bytes, file}。
 * file 是本机留的一份（临时目录），宿主不显示图片时可按路径再用文件读取工具打开。
 */
export async function fetchImage(url) {
  const u = toUrl(url); // 相对路径拼在站点根地址下面，站外地址在这里就被拒
  const get = async target => {
    const headers = { ...BASE_HEADERS, ...storageHeaders(), Cookie: cookieHeader(target), Referer: SITE.base + '/' };
    Object.assign(headers, await signHeaders({ method: 'GET', url: target, headers }));
    return fetchRetry(target, { timeoutMs: 20000, redirect: 'manual', headers });
  };
  let res = await get(u);
  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
    const next = new URL(res.headers.get('location'), u);
    if (!hostAllowed(next.host)) throw new ApiError(`图片跳转到了站外的地址，已停止：${next.host}`);
    res = await get(next);
  }
  if (!res.ok) throw new ApiError(`图片没有取到（HTTP ${res.status}）：${url.slice(0, 120)}`);
  const tooBig = () => new ApiError(`图片太大（超过 ${MAX_BYTES / 1024 / 1024} MB），请改用 ${SITE.prefix}_download 落盘后再看`);
  if ((Number(res.headers.get('content-length')) || 0) > MAX_BYTES) {
    await res.body?.cancel();
    throw tooBig();
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let ext = '';
  let head = Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    if (!ext) {
      // 文件头凑够 12 个字节就认：不是图片（文档、网页等）立即停，不把大文件下完
      head = Buffer.concat([head, chunk]);
      if (head.length >= 12) {
        ext = sniff(head);
        if (!ext) {
          await reader.cancel().catch(() => {});
          throw new ApiError(`这个地址返回的不是图片（文件头 ${head.toString('latin1', 0, 8).replace(/[^\x20-\x7e]/g, '.')}）；文档附件请用 ${SITE.prefix}_download 下载`);
        }
      }
    }
    total += chunk.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  if (!ext) throw new ApiError(`这个地址返回的不是图片（共 ${buf.length} 字节）：${url.slice(0, 120)}`);
  const dir = path.join(os.tmpdir(), `${SITE.prefix}-mcp-images`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}.${ext}`);
  fs.writeFileSync(file, buf);
  return { base64: buf.toString('base64'), mimeType: `image/${ext === 'jpg' ? 'jpeg' : ext}`, bytes: buf.length, file };
}
