#!/usr/bin/env node
// __TITLE__ 的 MCP 服务器（stdio）：登录、带登录态取页面或接口、列链接与附件、下载、看图。
// 站点专用的工具写在 lib/site.mjs 里（那里有读和写的例子），本文件不用动。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import * as auth from './lib/auth.mjs';
import { registerSiteTools } from './lib/site.mjs';
import { ApiError, assertReadOnly, fetchPageAuth, parseJson, siteUrl, toUrl } from './lib/http.mjs';
import { html2text, makeNameMatcher, shape } from './lib/text.mjs';
import { extractLinks } from './lib/links.mjs';
import { downloadTo, assertAbsoluteDir } from './lib/download.mjs';
import { IMAGE_BUDGET, INLINE_MAX_BYTES, fetchImage } from './lib/image.mjs';
import { fitLines, withinBudget } from './lib/budget.mjs';
import { confirmGate } from './lib/write.mjs';
import { DEFAULT_DOWNLOAD_DIR, SESSION_FILE, SITE } from './lib/config.mjs';

const P = SITE.prefix;
const version = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

const server = new McpServer(
  { name: P, version },
  {
    instructions: [
      `${SITE.name}（${SITE.base}）的工具集。`,
      SITE.noLogin
        ? '这个站不用登录，所有工具随时可用。'
        : `登录全自动：所有工具开工前检查登录，过期自动重新登录；需要人亲自登录时，调用 ${P}_login(mode="manual") 弹出窗口让用户自己登一次，再用 ${P}_login_status 确认。`,
      `读内容优先用站点专用的工具（它们把结果整理好了）；没有专用工具时用 ${P}_get 取页面或接口、${P}_links 列页面上的链接和附件。`,
      `${P}_get 只读（默认只发 GET，地址里带 delete、approve 这类动作词的也不发）；会改动站点数据的操作只有登记过的专用工具能做。`,
      `写工具第一次调用只返回预览和一个确认码：把预览原样给用户看，用户明确同意后带上 confirm="确认码" 再调用才会提交。不要替用户同意；客户端弹出确认窗口时以用户在窗口里的选择为准。`,
      `引用站点上的内容时带上工具给出的原文链接。`,
      `每次输出都有大小上限：超出的部分不会到模型这里，所以条数多时先筛选、再分段，不要一次要一大篇。`,
      ...SITE.notes,
    ].join('\n'),
  }
);

// 所有文字输出都过一遍预算：宿主对单次输出有硬上限，超了会被截断
const text = t => ({ content: [{ type: 'text', text: withinBudget(typeof t === 'string' ? t : JSON.stringify(t, null, 2)) }] });

/**
 * 写工具的确认（站点专用的写工具都用它）：
 * 客户端支持「弹窗问用户」（MCP elicitation）时，直接弹窗把预览给用户看，用户点同意才放行——这一步 Agent 替代不了；
 * 不支持时退回确认码：第一次只返回预览和确认码，用户同意后 Agent 带确认码再调用。
 * 返回 { approval }（放行，交给 writeRequest / upload）或 { preview }（工具原样返回这段文字）。
 */
async function confirmWrite(opts) {
  const gate = confirmGate(opts);
  if (gate.approval || opts.confirm) return gate;
  const canAsk = !!server.server.getClientCapabilities()?.elicitation && !process.env.MCP_NO_ELICIT;
  if (!canAsk) return gate;
  try {
    const r = await server.server.elicitInput(
      {
        message: `${SITE.name}：${gate.preview.split('\n\n把这份预览原样给用户看')[0]}\n\n同意就勾选「同意提交」再确认。`,
        requestedSchema: { type: 'object', properties: { approve: { type: 'boolean', title: '同意提交', description: '勾选后才会真正提交', default: false } }, required: ['approve'] },
      },
      { timeout: 5 * 60_000 }
    );
    if (r.action === 'accept' && r.content?.approve === true) return confirmGate({ ...opts, confirm: gate.code });
    return { preview: `用户在确认窗口里没有同意（${r.action === 'accept' ? '没有勾选同意' : r.action === 'decline' ? '点了拒绝' : '关掉了窗口'}），什么也没有提交。要改内容就按用户的意思改了再调用。` };
  } catch {
    return gate; // 客户端声明了却弹不出来（或超时）：退回确认码这条路
  }
}
const fail = e => ({ isError: true, content: [{ type: 'text', text: `❌ ${e.message}` }] });
// 每个工具开工前确认登录态：冷启动直接登录，登录不了就把原因说清楚
const ensure = async () => {
  const me = await auth.ensureSession();
  if (!me.loggedIn) throw new ApiError(me.reason || `未能登录${SITE.name}，请先调用 ${P}_login`);
  return me;
};

/** 一段清单：条目逐行装进预算，装不下的说明还有多少 */
function listSection({ head, items, line, budget = 12000, more = '缩小范围后再取', tail = [] }) {
  if (!items.length) return [];
  const { lines, shown, dropped } = fitLines(items, { line, budget });
  const out = ['', head + (dropped ? `（只列出前 ${shown} 个）` : '') + '：', ...lines];
  if (dropped) out.push(`（还有 ${dropped} 个没列出，${more}）`);
  return [...out, ...tail];
}

// ---------- 登录状态与登录 ----------
server.registerTool(`${P}_login_status`, { title: `${SITE.name}登录状态`, description: `查看${SITE.name}的登录状态、上次登录时间，以及手动登录窗口的结果`, inputSchema: {} }, async () => {
  try {
    if (SITE.noLogin) return text('这个站不用登录，随时可用。');
    const manual = auth.manualLoginStatus();
    const me = await auth.ensureSession({ fresh: true });
    const lines = [];
    if (me.loggedIn) {
      let savedAt = '';
      try {
        savedAt = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')).savedAt || '';
      } catch {}
      lines.push(`✅ 已登录${me.autoRelogin ? '（刚自动重新登录）' : ''}${savedAt ? `，上次登录时间 ${savedAt}` : ''}`);
    } else lines.push(`❌ 未登录：${me.reason || '原因未知'}`);
    if (manual.status === 'pending') lines.push('手动登录窗口已打开，等待用户完成登录。');
    if (manual.status === 'failed') lines.push(`上次手动登录没有完成：${manual.error}`);
    lines.push('登录态过期后各工具会自动重新登录，无需手动操作。');
    return text(lines.join('\n'));
  } catch (e) {
    return fail(e);
  }
});

// ---------- 登录（不用登录的站点不提供这个工具）----------
if (!SITE.noLogin)
  server.registerTool(
    `${P}_login`,
  {
    title: `${SITE.name}登录`,
    description: `登录${SITE.name}。mode=auto（默认）：自动登录（账号密码接口或浏览器），约 5 秒；mode=manual：弹出一个登录窗口让用户自己登（5 分钟内完成即可），用于必须人亲自登录（扫码、验证码）的情况。`,
    inputSchema: { mode: z.enum(['auto', 'manual']).default('auto').describe('auto=自动登录；manual=弹出窗口由用户登录') },
  },
  async ({ mode }) => {
    try {
      if (mode === 'manual') {
        auth.startManualLogin();
        return text('已打开登录窗口，请在 5 分钟内完成登录；登完调用登录状态工具确认。');
      }
      const me = await auth.login({ fresh: true }); // 明确要求登录：不冷却，每次都真试
      return text(`✅ 登录成功，登录态已保存`);
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- 取页面或接口（只读）----------
/** <prefix>_get 只读：查询类接口也有用 POST 的，确认它只查不写后，把路径登记在站点设定的 postPaths 里才放行 */
const postAllowed = p => {
  const pathname = toUrl(p).pathname;
  return SITE.postPaths.some(x => (x instanceof RegExp ? x.test(pathname) : String(x) === pathname));
};

server.registerTool(
  `${P}_get`,
  {
    title: `取${SITE.name}的页面或接口`,
    description: `带登录态请求${SITE.name}站内的一个页面或接口（只读）。给站内路径（以 / 开头）或站内完整地址。网页默认去掉标签只留文字，接口原样返回 JSON；内容太长会分段，按提示用 offset 接着取。摸不清接口时，在项目目录跑 node tools/probe.mjs <页面地址> 看页面真实发出的请求。`,
    inputSchema: {
      path: z.string().min(1).describe('站内路径（如 /api/list）或站内完整地址'),
      method: z.enum(['GET', 'POST']).default('GET').describe('默认 GET；POST 只对登记过的查询接口放行'),
      query: z.record(z.string()).optional().describe('地址参数'),
      body: z.string().optional().describe('请求体原样发送（配合 body_type）'),
      body_type: z.enum(['json', 'form', 'text']).default('json').describe('请求体格式：json（默认）、form（a=1&b=2 表单）、text（原样）'),
      headers: z.record(z.string()).optional().describe('额外的请求头'),
      format: z.enum(['auto', 'text', 'json', 'html']).default('auto').describe('auto=接口给 JSON、网页给文字；text=只留文字；json=原样 JSON（带结构速览）；html=网页原文'),
      around: z.string().optional().describe('只看原文里这个关键词附近的片段（摸页面结构用）'),
      offset: z.number().int().min(0).default(0).describe('从第几个字符开始取'),
      max_chars: z.number().int().min(200).max(20000).default(6000).describe('本次最多返回多少字符'),
    },
  },
  async ({ path: p, method, query, body, body_type, headers, format, around, offset, max_chars }) => {
    try {
      // 站外地址、看起来会改数据的 GET 先拒掉，不必等登录（没登录时登录可能要等很久）
      if (method === 'GET') assertReadOnly(p);
      else toUrl(p);
      if (method !== 'GET' && !postAllowed(p)) {
        return fail(
          new ApiError(
            `${P}_get 只读：对非 GET 请求，要先把确认「只查不写」的接口路径登记到站点设定的 postPaths 里；会改动数据的接口做成站点专用工具（写法见 lib/site.mjs）`
          )
        );
      }
      let payload = {};
      if (body != null) {
        if (body_type === 'json') {
          try {
            payload.json = JSON.parse(body);
          } catch {
            return fail(new ApiError('body 不是合法的 JSON（要发表单就用 body_type=form）'));
          }
        } else if (body_type === 'form') payload.form = Object.fromEntries(new URLSearchParams(body));
        else payload.body = body;
      }
      await ensure();
      const r = await fetchPageAuth(p, { method, params: query, ...payload, headers, maxRedirects: 5 });
      const raw = await r.text();
      const type = r.headers.get('content-type') || '';
      const head = `${method} ${p} → HTTP ${r.status} ｜ 最终地址 ${r.url.href} ｜ ${type || '类型未知'} ｜ 共 ${raw.length} 字`;
      if (around) {
        const out = [];
        let i = -1;
        while ((i = raw.indexOf(around, i + 1)) !== -1 && out.length < 3) out.push(`--- 第 ${i + 1} 字附近\n${raw.slice(Math.max(0, i - 300), i + 300)}`);
        return text([head, ...(out.length ? out : [`原文里没有找到「${around}」`])].join('\n'));
      }
      if (format === 'json' || (format === 'auto' && /json/i.test(type))) {
        let j;
        try {
          j = parseJson(raw, r.status);
        } catch (e) {
          if (format === 'auto' && e instanceof ApiError) {
            // 类型头说是 JSON 其实不是：当文字给
            return text([head, raw.slice(offset, offset + max_chars), offset + max_chars < raw.length ? `【未完】继续取：${P}_get(path=${JSON.stringify(p)}, offset=${offset + max_chars})` : '【取完】'].join('\n'));
          }
          throw e;
        }
        const out = JSON.stringify(j, null, 1);
        return text([head, `结构速览：\n${shape(j)}`, '', out.slice(offset, offset + max_chars), offset + max_chars < out.length ? `【未完】继续取：${P}_get(path=${JSON.stringify(p)}, offset=${offset + max_chars}，其余参数与这次相同)` : '【取完】'].join('\n'));
      }
      const out = format === 'html' ? raw : html2text(raw);
      const sparse = format !== 'html' && raw.length > 2000 && out.length < Math.min(300, raw.length / 50);
      return text(
        [
          head,
          out.slice(offset, offset + max_chars) || '（没有文字内容）',
          sparse ? `这一页去掉标签后几乎没有文字：多半是单页应用，内容由接口来。用 node tools/probe.mjs ${p} 看它真实发出的请求，或用 format=html、around=关键词 看原文。` : '',
          offset + max_chars < out.length ? `【未完】继续取：${P}_get(path=${JSON.stringify(p)}, offset=${offset + max_chars}${method !== 'GET' ? '，其余参数与这次相同' : ''})` : '【取完】',
        ]
          .filter(Boolean)
          .join('\n')
      );
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- 列链接与附件 ----------
server.registerTool(
  `${P}_links`,
  {
    title: `列${SITE.name}页面上的链接与附件`,
    description: `取一个页面，列出上面的链接、看着像文件的附件和图片（都带完整地址）。找入口、找附件时用。`,
    inputSchema: {
      path: z.string().min(1).describe('站内路径或站内完整地址'),
      kind: z.enum(['all', 'links', 'attachments', 'images']).default('all').describe('列哪一类'),
      filter: z.string().optional().describe('只列文字或地址含这些词的：空格隔开的词要同时含，| 或逗号隔开的几组满足其一'),
      max: z.number().int().min(5).max(200).default(60).describe('每类最多列几个'),
    },
  },
  async ({ path: p, kind, filter, max }) => {
    try {
      assertReadOnly(p);
      await ensure();
      const r = await fetchPageAuth(p, { maxRedirects: 5 });
      const html = await r.text();
      const all = extractLinks(html, r.url.href);
      const match = makeNameMatcher(filter);
      const keep = (list, f) => list.filter(f).slice(0, max);
      const lines = [`《${(html.match(/<title>([^<]*)<\/title>/i) || [])[1]?.trim() || p}》 ${r.url.href}`];
      if (kind === 'all' || kind === 'attachments') {
        const items = keep(all.attachments, a => match(`${a.text} ${a.href}`));
        lines.push(...listSection({ head: `附件 ${items.length} 个`, items, line: (a, i) => `${i + 1}. ${a.text} ｜ ${a.href}`, more: '用 filter 按文件名筛', tail: items.length ? [`（下载：${P}_download(url="上面某个附件的地址")）`] : [] }));
      }
      if (kind === 'all' || kind === 'links') lines.push(...listSection({ head: `链接 ${all.links.length} 个`, items: keep(all.links, a => match(`${a.text} ${a.href}`)), line: a => `- ${a.text} → ${a.href}`, more: '用 filter 筛' }));
      if (kind === 'all' || kind === 'images') {
        const items = keep(all.images, a => match(`${a.alt} ${a.src}`));
        lines.push(...listSection({ head: `图片 ${items.length} 张`, items, line: (a, i) => `${i + 1}. ${a.alt || '（无说明）'} ｜ ${a.src}`, more: '用 filter 筛', tail: items.length ? [`（看图：${P}_image(url=["上面某张图片的地址"])）`] : [] }));
      }
      if (!all.links.length && !all.attachments.length && !all.images.length) lines.push('这一页上没有链接、附件和图片（多半是单页应用，内容靠脚本生成）。');
      return text(lines.join('\n'));
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- 下载 ----------
server.registerTool(
  `${P}_download`,
  {
    title: `下载${SITE.name}的附件`,
    description: `带登录态下载站内的一个附件（链接工具列出的地址），存到本机，返回保存路径。`,
    inputSchema: {
      url: z.string().min(1).describe('附件的站内地址'),
      save_dir: z.string().optional().describe(`保存目录，必须是绝对路径；默认 ${DEFAULT_DOWNLOAD_DIR}`),
      name: z.string().optional().describe('保存的文件名（省略时用站点给出的文件名）'),
    },
  },
  async ({ url, save_dir, name }) => {
    try {
      if (!/^https?:/.test(url) && !url.startsWith('/')) return fail(new ApiError('附件地址要以 / 开头或是完整的站内地址'));
      assertReadOnly(url);
      await ensure();
      const r = await withReloginDownload(url, { dir: save_dir ? assertAbsoluteDir(save_dir) : DEFAULT_DOWNLOAD_DIR, fallbackName: name || '' });
      return text(`${r.reused ? '已存在，直接复用' : '已下载'}：${r.file}（${(r.bytes / 1024).toFixed(1)} KB）\n来源：${new URL(url, SITE.base).href}`);
    } catch (e) {
      return fail(e);
    }
  }
);
// 下载途中登录失效：重登一次再来（只读操作，重发是安全的）
async function withReloginDownload(url, opts) {
  try {
    return await downloadTo(url, opts);
  } catch (e) {
    if (e.name === 'AuthRequiredError') {
      const me = await auth.login();
      if (me) return downloadTo(url, opts);
    }
    throw e;
  }
}

// ---------- 看图 ----------
server.registerTool(
  `${P}_image`,
  {
    title: `看${SITE.name}里的图片`,
    description: `直接取站内的图片（链接工具列出的图片地址），一次最多 8 张；图片随结果返回，同时在本机留一份。`,
    inputSchema: { url: z.array(z.string()).min(1).max(8).describe('图片地址，可多张') },
  },
  async ({ url }) => {
    try {
      for (const u of url) assertReadOnly(u);
      await ensure();
      const content = [];
      let failed = 0;
      let used = 0;
      for (const u of url) {
        try {
          const img = await fetchImage(u);
          const kb = `${(img.bytes / 1024).toFixed(1)} KB`;
          // 单张太大、或这次已经给了够多的图：只给本机路径，免得把对话撑爆（需要时单独再取，或用文件读取工具打开）
          if (img.bytes > INLINE_MAX_BYTES) content.push({ type: 'text', text: `${u}（${kb}，太大不直接给模型看，已存到本机 ${img.file}）` });
          else if (used + img.bytes > IMAGE_BUDGET) content.push({ type: 'text', text: `${u}（${kb}，这次给的图已经够多，没直接附上；已存到本机 ${img.file}，要看就单独再取）` });
          else {
            used += img.bytes;
            content.push({ type: 'text', text: `${u}（${kb}，本机留存 ${img.file}）` }, { type: 'image', data: img.base64, mimeType: img.mimeType });
          }
        } catch (e) {
          failed++;
          content.push({ type: 'text', text: `❌ ${u}：${e.message}` });
        }
      }
      return { content, isError: failed === url.length || undefined };
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- 站点专用的工具 ----------
registerSiteTools(server, { ensure, text, fail, listSection, shape, siteUrl, confirmWrite });

await server.connect(new StdioServerTransport());
