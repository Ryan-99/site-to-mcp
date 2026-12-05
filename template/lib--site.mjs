// 站点专用的工具写在这个文件里，写完不用动 server.mjs。
// 每个工具 = 确认登录 → 请求 → 只挑有用的部分 → 按预算输出。通用底座（取页面、列链接、下载、看图、登录）已经在 server.mjs 里，不必重复。
//
// 读的工具：结果只挑模型用得上的字段；清单里每条带上「下一步怎么调用」；太长的内容分段并给出接着取的写法。
// 写的工具（提交、修改、删除、上传）守四条，前两条底座强制，不照做就发不出去：
//   ① 接口先登记到 lib/config.mjs 的 writes 里，再调 lib/write.mjs 的 writeRequest / upload（方法、路径以登记为准）
//   ② 先过 ctx.confirmWrite：没确认时它返回 { preview }，工具原样返回；用户同意后它返回 { approval }，交给 writeRequest / upload。
//      客户端能弹窗时由用户在窗口里点同意；不能时 Agent 拿预览里的确认码再调一次。工具带一个 confirm 参数接这个确认码
//   ③ 提交前先查有没有重复的；提交后回读一次，把结果（编号、链接）报给用户
//   ④ 删除这类撤不回的，登记时加 irreversible: true；删除前先读一次，预览里让人看清删的是哪条
// 每加一个工具，在 tools/mcp-check.mjs 顶部的 READ_CALLS / WRITE_CALLS 里补一条调用（联调会检查有没有漏）。
//
// 下面的例子默认都注释着；照着写的时候把例子复制出来改成这个站的真实接口。
import { z } from 'zod';
import fs from 'node:fs';
import { SITE } from './config.mjs';
import { apiAuth, fetchPageAuth } from './http.mjs';
import { plain, fmtSize } from './text.mjs';
import { formFields } from './links.mjs';
import { writeRequest, upload } from './write.mjs';

// 写工具都用这一个参数接确认码
const confirmArg = z.string().optional().describe('确认码：第一次调用不填，只返回预览；用户看过预览并同意后，填预览里给出的确认码再调用一次才会提交');

/** 把站点专用的工具注册到服务器上。ctx = { ensure, text, fail, listSection, shape, siteUrl, confirmWrite } */
export function registerSiteTools(server, ctx) {
  const P = SITE.prefix;

  // ===== 例一：读——搜索 =====
  /*
  server.registerTool(
    `${P}_search`,
    {
      title: '搜索',
      description: `在${SITE.name}里按关键词搜索，返回标题、摘要和读取方式。同一件事多换几种说法一起搜。`,
      inputSchema: {
        query: z.string().min(1).describe('关键词'),
        page: z.number().int().min(1).default(1).describe('页码，从 1 开始'),
      },
    },
    async ({ query, page }) => {
      try {
        await ctx.ensure();
        const j = (await apiAuth('/api/search', { method: 'POST', json: { keyword: query, page } })) ?? {}; // 返回的是信封里的 data；登录失效会自动重登一次
        const items = j.list ?? [];
        if (!items.length) return ctx.text(`没有搜到「${query}」。换个说法再搜，或按目录翻。`);
        return ctx.text(
          [
            `搜「${query}」第 ${page} 页：共 ${j.total} 条`,
            ...ctx.listSection({
              head: '结果',
              items,
              line: (it, i) =>
                `${i + 1}. ${plain(it.title)}\n   ${[it.author, it.updated].filter(Boolean).join(' ｜ ')}\n   摘要：${plain(it.summary).slice(0, 200)}\n   读取：${P}_read(id="${it.id}") ｜ 链接：${ctx.siteUrl(`/view/${it.id}`)}`,
            }),
            page * 20 < j.total ? `还有更多：${P}_search(query=${JSON.stringify(query)}, page=${page + 1})` : '',
          ]
            .filter(Boolean)
            .join('\n')
        );
      } catch (e) {
        return ctx.fail(e);
      }
    }
  );
  */

  // ===== 例二：写——新建工单（先预览，确认后提交；提交前查重；提交后回读）=====
  // 前提：lib/config.mjs 的 writes 里登记了 ticket_create: { method: 'POST', path: '/api/tickets', confirm: '新建一张工单' }
  /*
  server.registerTool(
    `${P}_ticket_create`,
    {
      title: '新建工单',
      description: `在${SITE.name}里新建一张工单。第一次调用只返回预览和确认码，用户同意后带确认码再调用才提交。`,
      inputSchema: {
        title: z.string().min(1).describe('标题'),
        body: z.string().min(1).describe('内容'),
        priority: z.enum(['低', '中', '高']).default('中').describe('优先级'),
        confirm: confirmArg,
      },
    },
    async ({ title, body, priority, confirm }) => {
      try {
        const payload = { title: title.trim(), body: body.trim(), priority };
        await ctx.ensure();
        // 提交前查重：同样标题的未关闭工单已经有一张时，不重复建（预览之前就查，免得用户同意了才发现重复）
        const dup = await apiAuth('/api/tickets', { params: { keyword: payload.title, status: 'open' } });
        const same = (dup?.list ?? []).find(t => t.title === payload.title);
        if (same) return ctx.text(`已有一张标题相同的未关闭工单（编号 ${same.id}），没有重复新建。要继续新建请换个标题。`);
        const gate = await ctx.confirmWrite({ key: 'ticket_create', payload, confirm });
        if (gate.preview) return ctx.text(gate.preview);
        const r = await writeRequest('ticket_create', { json: payload, approval: gate.approval });
        const id = r.json?.data?.id;
        const created = id ? await apiAuth(`/api/tickets/${id}`).catch(() => null) : null; // 回读一次
        return ctx.text(`✅ 已新建工单${id ? `（编号 ${id}）` : ''}${created?.status ? `，当前状态 ${created.status}` : ''}\n链接：${ctx.siteUrl(`/tickets/${id ?? ''}`)}`);
      } catch (e) {
        return ctx.fail(e);
      }
    }
  );
  */

  // ===== 例三：写——上传附件 =====
  // 前提：writes 里登记了 attachment_upload: { method: 'POST', path: '/api/attachments', fileField: 'file', confirm: '上传一个附件' }
  /*
  server.registerTool(
    `${P}_attachment_upload`,
    {
      title: '上传附件',
      description: `把本机的一个文件上传到${SITE.name}，返回附件编号。第一次调用只返回预览和确认码。`,
      inputSchema: {
        file: z.string().min(1).describe('本机文件的绝对路径'),
        confirm: confirmArg,
      },
    },
    async ({ file, confirm }) => {
      try {
        if (!fs.existsSync(file)) return ctx.fail(new Error(`找不到这个文件：${file}`));
        const gate = await ctx.confirmWrite({ key: 'attachment_upload', payload: { file, size: fmtSize(fs.statSync(file).size) }, confirm });
        if (gate.preview) return ctx.text(gate.preview);
        await ctx.ensure();
        const r = await upload('attachment_upload', { file, approval: gate.approval });
        return ctx.text(`✅ 已上传：${JSON.stringify(r.json?.data ?? r.text.slice(0, 200))}`);
      } catch (e) {
        return ctx.fail(e);
      }
    }
  );
  */

  // ===== 例四：写——删除（撤不回：先读一次，预览里让人看清删的是哪条；路径里的参数用 params 填）=====
  // 前提：writes 里登记了 ticket_delete: { method: 'DELETE', path: '/api/tickets/{id}', confirm: '删除一张工单', irreversible: true }
  /*
  server.registerTool(
    `${P}_ticket_delete`,
    {
      title: '删除工单',
      description: `删除${SITE.name}里的一张工单，删了撤不回。第一次调用只返回要删的那条和确认码。站点有「关闭」时优先用关闭。`,
      inputSchema: {
        id: z.string().min(1).describe('工单编号'),
        confirm: confirmArg,
      },
    },
    async ({ id, confirm }) => {
      try {
        await ctx.ensure();
        const t = await apiAuth(`/api/tickets/${id}`); // 先读一次：编号不存在就在这里报，不会去删
        const gate = await ctx.confirmWrite({ key: 'ticket_delete', what: `删除工单 ${id}「${plain(t.title)}」`, payload: { id, title: plain(t.title), status: t.status }, confirm });
        if (gate.preview) return ctx.text(gate.preview);
        await writeRequest('ticket_delete', { params: { id }, approval: gate.approval });
        return ctx.text(`✅ 已删除工单 ${id}`);
      } catch (e) {
        return ctx.fail(e);
      }
    }
  );
  */

  // ===== 例五：写——传统表单站点（没有接口，提交的是网页上的表单）=====
  // 分两步：先取表单页，用 formFields 把站点塞在表单里的隐藏字段（防伪令牌等）原样拿出来；再并上用户填的内容，提交到表单的地址。
  // 确认的是用户填的内容（payload），隐藏字段每次取都可能不同，不放进 payload。
  // 前提：writes 里登记了 ticket_form_create: { method: 'POST', path: '/tickets', confirm: '用表单新建一张工单' }
  /*
  server.registerTool(
    `${P}_ticket_form_create`,
    {
      title: '用表单新建工单',
      description: `走${SITE.name}的网页表单新建一张工单。第一次调用只返回预览和确认码。`,
      inputSchema: {
        title: z.string().min(1).describe('标题'),
        body: z.string().default('').describe('内容'),
        priority: z.enum(['低', '中', '高']).default('中').describe('优先级'),
        confirm: confirmArg,
      },
    },
    async ({ title, body, priority, confirm }) => {
      try {
        const payload = { title: title.trim(), body: body.trim(), priority };
        const gate = await ctx.confirmWrite({ key: 'ticket_form_create', payload, confirm });
        if (gate.preview) return ctx.text(gate.preview);
        await ctx.ensure();
        const page = await fetchPageAuth('/tickets/new');
        const form = formFields(await page.text(), page.url.href); // {action, method, fields}：fields 里有站点放的隐藏字段
        const r = await writeRequest('ticket_form_create', { form: { ...form.fields, ...payload }, approval: gate.approval });
        // 表单提交成功后站点通常跳到详情页：从跳转地址里取出编号，回读一次把真实结果报给用户
        const id = /\/tickets\/(\d+)/.exec(r.location)?.[1];
        const created = id ? await apiAuth(`/api/tickets/${id}`).catch(() => null) : null;
        if (!created) return ctx.text(`表单已提交（HTTP ${r.status}），但没能确认结果：${plain(r.text).slice(0, 200)}`);
        return ctx.text(`✅ 已新建工单（编号 ${created.id}）：${plain(created.title)}\n链接：${ctx.siteUrl(`/tickets/${created.id}`)}`);
      } catch (e) {
        return ctx.fail(e);
      }
    }
  );
  */
}
