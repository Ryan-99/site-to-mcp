# 站点专用工具与输出

## 先看通用工具够不够

| 工具 | 能做 |
|---|---|
| `<前缀>_get` | 取一个页面或接口（只读）；网页给文字、接口给 JSON 和结构速览；内容长了自动分段，并给出接着取的写法 |
| `<前缀>_links` | 列出页面上的链接、附件、图片（带完整地址） |
| `<前缀>_download` | 下载站内附件到本机 |
| `<前缀>_image` | 取站内图片给模型看 |

偶尔才查一次的东西，让 Agent 用通用工具就够了，不必每个接口都封。要写专用工具的是两种：

- **高频的读场景**：结果整理好，Agent 一次调用就拿到能用的东西，少走弯路、少读几万字。
- **写操作**：只能走专用工具。通用工具不开写口，`_get` 只发 GET（登记过的查询接口除外）。

## 读的工具：怎么设计

一个工具对应用户会说的一个场景。名字 = `<前缀>_<动作>_<对象>`：`jira_ticket_search`、`jira_ticket_read`、`oa_expense_submit`。

1. **只挑用得上的字段。** 清单里一条只要能分辨它是谁、状态如何；正文、大段描述留给「读详情」的工具。
2. **每条带下一步。** 清单里每条写明接着怎么调（详情工具的调用写法）和原文链接（`ctx.siteUrl(path)`）。用户问「这个的详细内容」，Agent 不用再想。
3. **分页。** 每页 10–20 条，末尾给下一页的调用写法。别一次给一百条。
4. **空结果和出错都给出口。** 「没有搜到 X。换个说法再搜，或去掉状态条件看全部。」比一个空数组有用。
5. **长内容分段。** 一页放不下的，给前一段加「接着取」的写法（`offset`）。
6. **参数写清楚。** 描述里说明含义和取值；取值固定的用枚举（`z.enum(['open', 'closed'])`），别让 Agent 猜；默认值给最常用的。
7. **描述写给 Agent 看。** 一句话说清什么时候用这个工具、和同类工具怎么分工。
8. **守预算。** 单次输出上限约 46000 字节，超了会被截断。条数多时先筛再取；清单用 `ctx.listSection`，装不下的它会说明还有多少。

好的输出长这样（每条能分辨、带下一步、末尾有翻页）：

```
搜「VPN」第 1 页：共 12 条
工单：
102. VPN 连接频繁掉线｜高｜open｜李工｜2026-12-01
   详情：jira_ticket_read(id="102") ｜ 链接：https://jira.x.com/browse/102
103. VPN 客户端安装失败｜中｜open｜王工｜2026-11-30
   详情：jira_ticket_read(id="103") ｜ 链接：https://jira.x.com/browse/103
还有更多：jira_ticket_search(keyword="VPN", page=2)
```

不好的输出：把接口返回的 JSON 原样倒出来（几十 KB，字段大半没用，一次还截断）。

## 怎么写

写在 `lib/site.mjs` 的 `registerSiteTools(server, ctx)` 里，照文件里注释着的例子复制出来改。不用动 `server.mjs`。

```js
server.registerTool(
  `${P}_ticket_read`,
  {
    title: '读工单',
    description: `按编号读一张工单的完整内容。`,       // 写给 Agent 看：什么时候用
    inputSchema: { id: z.string().min(1).describe('工单编号') },
  },
  async ({ id }) => {
    try {
      await ctx.ensure();                               // 确认登录（失效会自动重登，登不上会报出原因）
      const t = await apiAuth(`/api/tickets/${id}`);    // 返回信封里的 data；没登录自动重登；站点拒绝时带原话报错
      return ctx.text([`工单 #${t.id}：${plain(t.title)}`, `状态：${t.status} ｜ 处理人：${t.owner}`, '', t.body, '', `链接：${ctx.siteUrl(`/tickets/${t.id}`)}`].join('\n'));
    } catch (e) {
      return ctx.fail(e);                                // 原因是一句给人看的话
    }
  }
);
```

| 手头的需要 | 用什么 |
|---|---|
| 调数据接口 | `apiAuth(path, { method, params, json, form, headers, timeoutMs })` → 信封里的 `data` |
| 取网页的文字 | `fetchPageAuth(path)` → `html2text(await r.text())` |
| 取网页里的链接、附件 | `extractLinks(html, r.url.href)`（`lib/links.mjs`） |
| 取表单的隐藏字段 | `formFields(html, r.url.href)` → `{ action, method, fields }` |
| 清掉标题里的高亮标签 | `plain(s)` |
| 输出一段清单 | `ctx.listSection({ head, items, line, more })` |
| 拼给人点的站内地址 | `ctx.siteUrl(path)` |
| 文件大小 | `fmtSize(n)` |

同一个工具里可以并行发几个请求（`Promise.all`），比如一次用两三种说法搜。

## 传统表单站点（没有接口）

页面由服务端直接生成、提交靠表单的站：

- 读：`_get` 取文字、`_links` 列链接，通常不用写专用工具。
- 提交：先取表单页，`formFields()` 拿到提交地址、方法和站点塞在表单里的隐藏字段（防伪令牌等），并上用户填的内容，用 `writeRequest` 提交到登记好的地址；成功后站点一般跳到详情页，从返回的 `location` 里取出编号回读一次（`lib/site.mjs` 例五）。

## 写完

- 每加一个专用工具，在 `tools/mcp-check.mjs` 顶部的 `READ_CALLS` 里补一条调用（写工具补进 `WRITE_CALLS`，`args` 里不写 `confirm`），联调时才会被调到。漏了的话 `node tools/lint.mjs` 和联调都会报。
- 工具描述写清「什么时候用、返回什么」，不少于 10 个字；每个参数都要 `.describe('…')`。Agent 只看这些来挑工具、填参数，联调会检查。
- 写工具的 `confirm` 参数用 `lib/site.mjs` 里现成的 `confirmArg`，确认流程走 `ctx.confirmWrite`（`references/writes.md`）。
- 这个站怎么用最顺，每种工具一句话写进站点设定的 `notes`。
