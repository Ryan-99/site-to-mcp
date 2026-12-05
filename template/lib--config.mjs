import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// ===== 站点设定：换一个网站只改这一段 =====
export const SITE = {
  // 显示名；工具名前缀（只用小写字母、数字、下划线）。通用工具叫 <prefix>_get、<prefix>_links、<prefix>_download、<prefix>_image、<prefix>_login
  name: '__TITLE__',
  prefix: '__PREFIX__',
  // 站点根地址（不带末尾的斜杠）
  base: '__BASE__',
  // 允许访问的主机（含它们的子域）：取页面、调接口、下载、看图都只在这些主机里，站外地址一律拒绝
  hosts: ['__HOST__'],
  // 登录时浏览器先打开的页面
  home: '/',
  // 不用登录的站点（公开网站、文档站）设为 true：跳过所有登录动作
  noLogin: false,
  // 探活：一个最省事的只读请求，用来判断登录态还有没有效。挑「没登录时一定会露馅」的那个——
  // 没登录时它会被弹到登录地址、返回下面 authStatus 里的状态码，或者（接口）返回不在 okCodes 里的 code 且 message 含 authMessage
  probe: { path: '/', method: 'GET' },
  // 登录页地址的特征（对最终地址判断）
  loginUrl: /\/(login|signin|sso)([/?#.]|$)/i,
  // 这些状态码算没登录
  authStatus: [401, 403],
  // 接口信封：成功码有哪些；返回的 code 不在里面、且 message 含下面这些字时算没登录（探活是页面就原样留着）
  okCodes: [0, 200],
  authMessage: /未登录|请先登录|请重新登录|登录(已|过期|失效)|unauthori[sz]ed|not logged in/i,
  // 站点前面有统一身份门户（零信任、单点登录）时填门户的来源（协议://主机:端口）：代登录时要放行浏览器访问本机的客户端程序。没有就留空
  portal: '',
  // 登录信息不在 cookie 里、而在浏览器本地存储的站点：列出键名，并写明怎么拼请求头。例：
  //   storageAuth: { keys: ['token'], headers: items => ({ Authorization: `Bearer ${items.token}` }) }
  storageAuth: null,
  // 账号密码登录接口（有就填）。账号密码不写在这里：第一次运行 node cli.mjs login 时输入一次，加密保存在登录凭据文件夹（auth/account.json）；
  // 也可以用环境变量 SITE_LOGIN_USER / SITE_LOGIN_PASS（优先）。例：
  //   passwordLogin: { path: '/api/login', method: 'POST', json: { username: 'USER', password: 'PASS' }, ok: j => j.code === 0 }
  //   json 里的 'USER'、'PASS' 两个占位值会被换成账号密码
  passwordLogin: null,
  // 信封判定不合常规的站点，自己写：返回 'ok'（成功）、'auth'（没登录）、'error'（别的失败）、'none'（没有信封）
  envelope: null,
  // 账号密码接口、浏览器代登录都不合适时（要先取验证参数再登录、换令牌、用刷新令牌续期……）自己写登录流程。
  // 做完以探活为准；账号密码从 credentials 拿（node cli.mjs login 输入的），不写在这里。例：
  //   customLogin: async ({ credentials, api, addCookies, setStorage }) => {
  //     const j = await api('/api/token', { method: 'POST', json: { user: credentials.user, pass: credentials.pass } });
  //     setStorage({ token: j.data.token });   // 配合 storageAuth 拼请求头
  //   },
  customLogin: null,
  // 请求签名：站点要求每个请求带前端现算的签名头（时间戳 + sign 这类）时写这个函数，返回要加的请求头。
  // 取页面、调接口、写操作、下载、看图都会带上。参数 { method, url (URL 对象), headers, body }。例：
  //   sign: ({ url }) => { const ts = String(Date.now()); return { 'X-Ts': ts, 'X-Sign': md5(url.pathname + ts + 'key') }; },
  sign: null,
  // 探活结果缓存多久（毫秒）：这段时间内各工具不再重复探活，站点少挨一半请求。设 0 表示每次都探
  probeTtlMs: 60000,

  // ---- 读 ----
  // 通用取数工具（<prefix>_get）默认只发 GET。查询类接口也有用 POST 的（很多站点的搜索就是）：
  // 确认它只查不写之后，把路径登记在这里（字符串或正则），<prefix>_get 才会对它发 POST
  postPaths: [],
  // 不少老系统用 GET 做删除、审批、退出。通用工具（取页面、列链接、下载、看图）遇到地址里有
  // delete、approve、logout 这类动作词的默认不发（词表见 lib/http.mjs 的 GET_DENY_WORDS）。
  // 确认某个地址只读（比如只是打开编辑页）后登记在这里放行（字符串或正则，对路径判断）
  getAllow: [],
  // 严格只读（敏感系统用）：填了就只放行这里登记的路径（字符串或正则），别的一律不取
  readPaths: null,
  // 单次输出上限（字节），默认 46000。用的 Agent 客户端上限更紧时调小
  outputBudget: 46000,
  // 一次看图调用里交给模型的图片总大小上限（字节），默认 6MB；超出的只给本机路径
  imageBudget: 6 * 1024 * 1024,

  // ---- 写（提交、修改、删除、上传）----
  // 会改动站点数据的接口：写在站点专用工具里（lib/site.mjs 有例子），并在这里登记，工具才调用得了（lib/write.mjs 守着这道门）
  //   confirm 是给用户看的一句话，说明这一步会做什么；上传接口用 fileField 指明文件放在哪个字段；
  //   删除这类撤不回的加 irreversible: true（预览里会醒目提示）
  writes: {
    //     ticket_create: { method: 'POST', path: '/api/tickets', confirm: '新建一张工单' },
    //     attachment_upload: { method: 'POST', path: '/api/attachments', fileField: 'file', confirm: '上传一个附件' },
    //     ticket_delete: { method: 'DELETE', path: '/api/tickets/{id}', confirm: '删除一张工单', irreversible: true },
  },
  // 防伪令牌（CSRF）：站点要求时才填。from=cookie（令牌在某个 cookie 里）｜meta（在页面的 <meta> 里）｜json（在一个接口的返回里，pick 是取值路径）
  //   header、field 二选一或都要：放进请求头，还是放进表单或请求体
  csrf: null,
  //   csrf: { from: 'cookie', name: 'XSRF-TOKEN', header: 'X-XSRF-TOKEN' },
  //   csrf: { from: 'meta', page: '/tickets/new', name: 'csrf-token', header: 'X-CSRF-Token' },
  //   csrf: { from: 'json', path: '/api/csrf', pick: 'data.token', field: '_csrf' },

  // 每个请求固定要带的请求头（有些站点校验 Referer、X-Requested-With 一类的）
  headers: {},
  // 写进 MCP 服务器的使用说明：这个站怎么用最顺（每种工具一句话，给调用它的 Agent 看）
  notes: [],
  // 注册进 Agent 客户端时要带的环境变量。注意：Agent 客户端拉起服务器时只传很少几个环境变量，
  // 服务器要用到的（指定的浏览器路径、个人偏好等）必须写在这里才会跟着登记一起生效。账号密码不放这里
  env: {},
};

const here = path.dirname(fileURLToPath(import.meta.url));

// 程序所在的目录；登录态在它下面的 auth 文件夹，写操作记录在它下面的 audit.log（环境变量 MCP_HOME 可改）
export const MCP_HOME = process.env.MCP_HOME || path.resolve(here, '..');
export const AUTH_DIR = path.join(MCP_HOME, 'auth');
export const SESSION_FILE = path.join(AUTH_DIR, 'session.json');
export const ACCOUNT_FILE = path.join(AUTH_DIR, 'account.json');
export const AUDIT_FILE = path.join(MCP_HOME, 'audit.log');
export const DEFAULT_DOWNLOAD_DIR = process.env.SITE_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', SITE.name.replace(/[\\/:*?"<>|]/g, ' ').trim());
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
export const BASE_HEADERS = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', ...SITE.headers };

/** 这台主机是不是站内允许访问的 */
export function hostAllowed(host) {
  const h = String(host || '').toLowerCase();
  return SITE.hosts.some(a => {
    const d = String(a).toLowerCase().replace(/^\./, '');
    return h === d || h.endsWith('.' + d);
  });
}

export const safeName = name =>
  (String(name ?? '')
    .replace(/[\\/:*?"<>|\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '') || 'file').slice(0, 150);
