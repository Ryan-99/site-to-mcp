#!/usr/bin/env node
// 演练站：一个带登录、查询、提交、修改、删除、上传的小网站，只在本机跑。拿来练手和验证封装出来的 MCP，不碰任何真实系统。
//   node server.mjs [--port 4310]        账号：任意用户名，密码 demo123
// 页面：/ 首页  /login 登录  /tickets 工单列表  /tickets/new 新建表单  /app 单页应用（内容靠脚本取接口）
// 接口（信封 {code, message, data}，code=0 成功；没登录 code=401）：
//   GET  /api/me                      探活用：没登录返回 401
//   GET  /api/tickets?keyword=&status=&page=
//   POST /api/search {keyword}        查询，但用的是 POST
//   GET  /api/csrf                    防伪令牌（每个会话一个；写接口要放进 X-CSRF-Token 请求头，表单要放进 _csrf 字段）
//   POST /api/tickets {title, body, priority}        新建
//   PATCH /api/tickets/{id} {title?, body?, priority?, status?}   修改
//   DELETE /api/tickets/{id}          删除
//   POST /api/attachments（multipart，文件字段 file） 上传
//   GET  /files/{id}/{name}           下载上传的附件；/files/handbook.pdf 下载一份内置手册
//   GET  /api/expire                  让当前会话立刻失效（练「登录过期自动重登」用）
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const port = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 4310);
const PASSWORD = 'demo123';

const sessions = new Map(); // sid -> {user, csrf}
const attachments = new Map(); // id -> {name, type, data}
let seq = 103; // 新工单的编号从预置工单之后开始
const tickets = [
  { id: 101, title: '打印机脱机', body: '三楼东侧打印机脱机，重启后恢复。', priority: '低', status: 'closed', owner: '张工', updated: '2026-11-20' },
  { id: 102, title: 'VPN 连接频繁掉线', body: '出差同事反馈每天掉线两三次。', priority: '高', status: 'open', owner: '李工', updated: '2026-12-01' },
  { id: 103, title: '报销系统打不开', body: '财务反馈周一早上打不开。', priority: '中', status: 'open', owner: '王工', updated: '2026-11-28' },
];

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = buf => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
// 现画一张 PNG（蓝绿两色块），给「看图」工具当样本
function png(w, h, color) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = color(x, y);
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const LOGO = png(160, 80, (x, y) => (x < 80 ? [0x00, 0x6c, 0xd9] : [0x53, 0xc7, 0x00]));
const HANDBOOK = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
);
const DOCX_LIKE = Buffer.concat([Buffer.from('PK\x03\x04'), crypto.randomBytes(2048)]);

const cookies = req =>
  Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => {
        const i = s.indexOf('=');
        return [s.slice(0, i), decodeURIComponent(s.slice(i + 1))];
      })
  );
const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const page = (res, html, code = 200, headers = {}) => {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(html);
};
const redirect = (res, location, headers = {}) => {
  res.writeHead(302, { location, ...headers });
  res.end();
};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const layout = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)} - 演练站</title></head><body>${body}</body></html>`;

const readBody = req =>
  new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
// 简易 multipart 解析：取出每个字段和文件
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const sep = Buffer.from(`--${(m?.[1] || m?.[2] || '').trim()}`);
  const parts = [];
  let at = buf.indexOf(sep);
  while (at !== -1) {
    const end = buf.indexOf(sep, at + sep.length);
    if (end === -1) break;
    let seg = buf.subarray(at + sep.length, end);
    if (seg[0] === 0x0d && seg[1] === 0x0a) seg = seg.subarray(2);
    if (seg.length >= 2 && seg[seg.length - 2] === 0x0d && seg[seg.length - 1] === 0x0a) seg = seg.subarray(0, seg.length - 2);
    const he = seg.indexOf('\r\n\r\n');
    if (he !== -1) {
      const header = seg.subarray(0, he).toString('utf8');
      parts.push({ name: /name="([^"]*)"/.exec(header)?.[1], filename: /filename="([^"]*)"/.exec(header)?.[1], type: /content-type:\s*([^\r\n]+)/i.exec(header)?.[1]?.trim(), content: seg.subarray(he + 4) });
    }
    at = end;
  }
  return parts;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const path = url.pathname;
  const sid = cookies(req).sid;
  const session = sid && sessions.get(sid);
  const needLogin = () => json(res, 401, { code: 401, message: '未登录或登录已过期', data: null });

  // ---- 登录 ----
  if (path === '/login' && req.method === 'GET') {
    const ticket = crypto.randomBytes(12).toString('hex');
    return page(
      res,
      layout(
        '登录',
        `<h1>登录</h1>${url.searchParams.get('error') ? '<p style="color:red">用户名或密码不对</p>' : ''}
         <form method="post" action="/login"><input type="hidden" name="_csrf" value="${ticket}">
         <p><label>用户名 <input name="username"></label></p><p><label>密码 <input name="password" type="password"></label></p>
         <p><button type="submit">登录</button></p></form><img src="/static/logo.png" alt="演练站标志">`
      ),
      200,
      { 'set-cookie': `csrf_ticket=${ticket}; Path=/; HttpOnly` }
    );
  }
  if (path === '/login' && req.method === 'POST') {
    const form = Object.fromEntries(new URLSearchParams((await readBody(req)).toString('utf8')));
    if (!form.username || form.password !== PASSWORD || form._csrf !== cookies(req).csrf_ticket) return redirect(res, '/login?error=1');
    const id = crypto.randomBytes(16).toString('hex');
    sessions.set(id, { user: form.username, csrf: crypto.randomBytes(16).toString('hex') });
    return redirect(res, '/', { 'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax` });
  }
  if (path === '/api/login' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    if (!body.username || body.password !== PASSWORD) return json(res, 200, { code: 10001, message: '用户名或密码不对', data: null });
    const id = crypto.randomBytes(16).toString('hex');
    sessions.set(id, { user: body.username, csrf: crypto.randomBytes(16).toString('hex') });
    return json(res, 200, { code: 0, message: 'ok', data: { user: body.username } }, { 'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax` });
  }
  if (path === '/logout') {
    if (session) sessions.delete(sid);
    return redirect(res, '/login', { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
  }

  // ---- 不用登录的静态文件 ----
  if (path === '/static/logo.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end(LOGO);
  }

  // ---- 下面都要登录 ----
  if (!session) {
    if (path.startsWith('/api/')) return needLogin();
    return redirect(res, '/login');
  }
  const csrfOk = req => req.headers['x-csrf-token'] === session.csrf;

  if (path === '/') {
    return page(
      res,
      layout(
        '首页',
        `<h1>演练站</h1><p>你好，${esc(session.user)}。</p><ul><li><a href="/tickets">工单列表</a></li><li><a href="/tickets/new">新建工单</a></li><li><a href="/files/handbook.pdf">操作手册.pdf</a></li><li><a href="/app">单页应用版</a></li><li><a href="/logout">退出登录</a></li></ul><img src="/static/logo.png" alt="演练站标志">`
      )
    );
  }
  if (path === '/api/me') return json(res, 200, { code: 0, message: 'ok', data: { user: session.user } });
  if (path === '/api/expire') {
    sessions.delete(sid);
    return json(res, 200, { code: 0, message: 'ok', data: { expired: true } }, { 'set-cookie': `sid=${sid}; Path=/; Max-Age=0` });
  }
  if (path === '/api/csrf') return json(res, 200, { code: 0, message: 'ok', data: { token: session.csrf } });

  // ---- 查询 ----
  const find = () => {
    const keyword = (url.searchParams.get('keyword') || '').toLowerCase();
    const status = url.searchParams.get('status') || '';
    const pageNo = Number(url.searchParams.get('page') || 1);
    const all = tickets.filter(t => (!keyword || `${t.title} ${t.body}`.toLowerCase().includes(keyword)) && (!status || t.status === status));
    return { total: all.length, list: all.slice((pageNo - 1) * 20, pageNo * 20) };
  };
  if (path === '/api/tickets' && req.method === 'GET') return json(res, 200, { code: 0, message: 'ok', data: find() });
  if (path === '/api/search' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    url.searchParams.set('keyword', body.keyword || '');
    return json(res, 200, { code: 0, message: 'ok', data: find() });
  }
  const one = /^\/api\/tickets\/(\d+)$/.exec(path);
  const ticket = one && tickets.find(t => t.id === Number(one[1]));
  if (one && req.method === 'GET') return ticket ? json(res, 200, { code: 0, message: 'ok', data: ticket }) : json(res, 200, { code: 40400, message: '工单不存在', data: null });

  // ---- 写：没带防伪令牌一律拒绝 ----
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
    if (!csrfOk(req)) return json(res, 403, { code: 40300, message: '防伪令牌无效', data: null });
  }
  if (path === '/api/tickets' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    if (!body.title) return json(res, 200, { code: 40000, message: '标题不能为空', data: null });
    const t = { id: ++seq, title: body.title, body: body.body || '', priority: body.priority || '中', status: 'open', owner: session.user, updated: new Date().toISOString().slice(0, 10) };
    tickets.unshift(t);
    return json(res, 200, { code: 0, message: 'ok', data: t });
  }
  if (one && req.method === 'PATCH') {
    if (!ticket) return json(res, 200, { code: 40400, message: '工单不存在', data: null });
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    for (const k of ['title', 'body', 'priority', 'status']) if (body[k] != null) ticket[k] = body[k];
    ticket.updated = new Date().toISOString().slice(0, 10);
    return json(res, 200, { code: 0, message: 'ok', data: ticket });
  }
  if (one && req.method === 'DELETE') {
    if (!ticket) return json(res, 200, { code: 40400, message: '工单不存在', data: null });
    tickets.splice(tickets.indexOf(ticket), 1);
    return json(res, 200, { code: 0, message: 'ok', data: { id: ticket.id } });
  }
  if (path === '/api/attachments' && req.method === 'POST') {
    const parts = parseMultipart(await readBody(req), req.headers['content-type']);
    const file = parts.find(p => p.filename !== undefined);
    if (!file) return json(res, 200, { code: 40000, message: '没有收到文件', data: null });
    const id = crypto.randomBytes(6).toString('hex');
    attachments.set(id, { name: file.filename || 'file', type: file.type || 'application/octet-stream', data: file.content, field: Object.fromEntries(parts.filter(p => p.filename === undefined).map(p => [p.name, p.content.toString('utf8')])) });
    return json(res, 200, { code: 0, message: 'ok', data: { id, name: attachments.get(id).name, size: file.content.length } });
  }
  const dl = /^\/files\/([a-z0-9]+)\/(.+)$/.exec(path);
  if (dl && req.method === 'GET') {
    const a = attachments.get(dl[1]);
    if (!a) return json(res, 200, { code: 40400, message: '附件不存在', data: null });
    res.writeHead(200, { 'content-type': a.type, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}` });
    return res.end(a.data);
  }
  if (path === '/files/handbook.pdf') {
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('操作手册.pdf')}` });
    return res.end(HANDBOOK);
  }
  // 登录失效时有的站点不报错，而是 200 返回一个登录页（类型头还标成文件）：下载工具要认得出来
  if (path === '/files/trap.bin') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(layout('登录', '<h1>请先登录</h1>'));
  }

  // ---- 服务端直出的页面与表单 ----
  if (path === '/tickets' && req.method === 'GET') {
    return page(
      res,
      layout(
        '工单',
        `<h1>工单列表</h1><p><a href="/tickets/new">新建工单</a> ｜ <a href="/files/handbook.pdf">操作手册.pdf</a></p>
         <table>${tickets.map(t => `<tr><td><a href="/api/tickets/${t.id}">${esc(t.title)}</a></td><td>${esc(t.priority)}</td><td>${esc(t.status)}</td><td>${esc(t.owner)}</td></tr>`).join('')}</table><img src="/static/logo.png" alt="演练站标志">`
      )
    );
  }
  if (path === '/tickets/new') {
    return page(
      res,
      layout(
        '新建工单',
        `<h1>新建工单</h1><meta name="csrf-token" content="${session.csrf}">
         <form method="post" action="/tickets"><input type="hidden" name="_csrf" value="${session.csrf}">
         <p><label>标题 <input name="title"></label></p><p><label>内容 <textarea name="body"></textarea></label></p>
         <p><label>优先级 <select name="priority"><option>低</option><option selected>中</option><option>高</option></select></label></p>
         <p><button type="submit">提交</button></p></form>`,
      )
    );
  }
  if (path === '/tickets' && req.method === 'POST') {
    const form = Object.fromEntries(new URLSearchParams((await readBody(req)).toString('utf8')));
    if (form._csrf !== session.csrf) return page(res, layout('出错', '<h1>防伪令牌无效</h1>'), 403);
    if (!form.title) return page(res, layout('出错', '<h1>标题不能为空</h1>'), 400);
    const t = { id: ++seq, title: form.title, body: form.body || '', priority: form.priority || '中', status: 'open', owner: session.user, updated: new Date().toISOString().slice(0, 10) };
    tickets.unshift(t);
    return redirect(res, `/tickets/${t.id}`);
  }
  if (path === '/app') {
    return page(
      res,
      layout(
        '单页应用',
        `<div id="app"></div><script>fetch('/api/tickets?status=open').then(r => r.json()).then(j => { document.getElementById('app').innerHTML = '<h1>未关闭的工单</h1><ul>' + j.data.list.map(t => '<li>' + t.title + '</li>').join('') + '</ul>'; });</script>`
      )
    );
  }
  const pageOne = /^\/tickets\/(\d+)$/.exec(path);
  if (pageOne && req.method === 'GET') {
    const t = tickets.find(x => x.id === Number(pageOne[1]));
    return t ? page(res, layout(t.title, `<h1>${esc(t.title)}</h1><p>${esc(t.body)}</p><p>${esc(t.priority)} ｜ ${esc(t.status)} ｜ ${esc(t.owner)}</p><p><a href="/tickets">返回列表</a></p>`)) : page(res, layout('不存在', '<h1>工单不存在</h1>'), 404);
  }
  json(res, 404, { code: 404, message: `没有这个地址：${req.method} ${path}`, data: null });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`演练站已启动：http://127.0.0.1:${port}（账号：任意用户名，密码 ${PASSWORD}）。按 Ctrl+C 停止。`);
});
