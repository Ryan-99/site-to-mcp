import { chromium } from 'playwright-core';
import { SITE } from './config.mjs';

// 能用的浏览器按这个顺序找：环境变量 MCP_CHROMIUM_PATH 指定的 → Playwright 自带的 Chromium → 系统装的 Edge → 系统装的 Chrome。
// 后两个不用另外下载（别人电脑上通常直接就有）。找到后记住，后面的登录不再逐个试。
let picked = null;

const candidates = () =>
  [
    process.env.MCP_CHROMIUM_PATH && { label: '环境变量 MCP_CHROMIUM_PATH 指定的浏览器', opts: { executablePath: process.env.MCP_CHROMIUM_PATH } },
    { label: '自带的 Chromium 内核（Playwright）', opts: {} },
    { label: '系统自带的 Edge', opts: { channel: 'msedge' } },
    { label: '系统自带的 Chrome', opts: { channel: 'chrome' } },
  ].filter(Boolean);

const firstLine = e => String(e?.message ?? e).split('\n')[0].slice(0, 160);

async function tryCandidates({ headless }) {
  const failed = [];
  for (const c of candidates()) {
    try {
      const browser = await chromium.launch({ headless, ...c.opts });
      picked = c;
      return { browser, label: c.label };
    } catch (e) {
      failed.push(`${c.label}：${firstLine(e)}`);
    }
  }
  throw new Error(['没有找到能用的浏览器。', ...failed, '装一个 Microsoft Edge 或 Chrome 后重试，或用环境变量 MCP_CHROMIUM_PATH 指定浏览器程序。'].join('\n'));
}

/** 起一个浏览器；用哪一个见文件上方的顺序 */
export async function launch({ headless = true } = {}) {
  if (picked) {
    try {
      return await chromium.launch({ headless, ...picked.opts });
    } catch {
      picked = null; // 记住的那个起不来了（比如被卸载），重新找
    }
  }
  return (await tryCandidates({ headless })).browser;
}

/** 只问「会用哪个浏览器」，起一下就关；自检用 */
export async function detectBrowser() {
  if (picked) {
    const b = await chromium.launch({ headless: true, ...picked.opts }).catch(() => null);
    if (b) {
      await b.close();
      return picked.label;
    }
    picked = null;
  }
  const r = await tryCandidates({ headless: true });
  await r.browser.close();
  return r.label;
}

/**
 * 给站点用的浏览器上下文。站点前面有统一身份门户时，门户页面要和本机的客户端程序（回环地址）对话，
 * 而浏览器把「访问本机网络」做成了一项默认拒绝的权限：不放行的话门户找不到客户端，只会停在登录页。
 */
export async function newSiteContext(browser) {
  const context = await browser.newContext();
  if (SITE.portal) await context.grantPermissions(['local-network-access'], { origin: new URL(SITE.portal).origin }).catch(() => {});
  return context;
}
