#!/usr/bin/env node
// 终端入口（自己调试和第一次登录时用，不经过 Agent）
//   node cli.mjs login                       登录并保存登录态。站点用账号密码登录、且还没保存过账号时，会提示输入一次（密码不显示）
//   node cli.mjs logout                      忘掉本机保存的登录态和账号
//   node cli.mjs whoami                      查看登录状态
//   node cli.mjs get <路径> [--method GET|POST|PATCH|DELETE] [--query a=1,b=2] [--json '{"k":1}'] [--form a=1,b=2]
//                               [--around 关键词] [--chars N] [--html] [--shape] [--no-relogin]
//     带登录态请求一个页面或接口并打印：默认网页给文字、接口给结构速览；--html 给原文，--around 看关键词附近片段
//     带值的参数两种写法都认：--around 关键词 或 --around=关键词
//     --no-relogin 只带上保存的登录态，不探活、不自动重登：看站点原样返回什么（想看没登录时的返回，先 node cli.mjs logout）
//     路径写成 /api/list；在 Git Bash 里它会把 / 开头的参数当成电脑上的路径改掉，这时写成 api/list 或 //api/list
import * as auth from './lib/auth.mjs';
import { fetchPage, fetchPageAuth, parseJson } from './lib/http.mjs';
import { html2text, shape } from './lib/text.mjs';
import { SITE } from './lib/config.mjs';

const USAGE = '用法: node cli.mjs [login|logout|whoami|get <路径> …]';
const pairs = s => Object.fromEntries(String(s ?? '').split(',').map(kv => kv.split('=').map(decodeURIComponent)).filter(a => a[0]));
// 带值的参数两种写法都认：--name value 和 --name=value。后面没跟值（或跟的是另一个参数）就当没给
const val = (rest, name) => {
  const i = rest.indexOf(`--${name}`);
  if (i !== -1) return rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : undefined;
  const a = rest.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : undefined;
};
// 不带值的开关：--html、--shape、--no-relogin
const has = (rest, name) => rest.includes(`--${name}`);

// 向终端要一行输入：hidden=true 时不回显（密码）。输入流已经关了就返回空串。
// 不用 readline：它在非终端的输入流上行为不稳，这里自己按行切，管道输入（测试、脚本）和真终端都一样
let pending = ''; // 已经读到、还没被取走的输入
const takePending = () => {
  const i = pending.search(/[\r\n]/);
  if (i === -1) return null;
  const line = pending.slice(0, i);
  pending = pending.slice(i + 1).replace(/^\n/, '');
  return line;
};
const readLine = ({ hidden = false } = {}) =>
  new Promise(resolve => {
    const ready = takePending();
    if (ready !== null) return resolve(ready);
    const stdin = process.stdin;
    const tty = !!stdin.isTTY;
    if (hidden && tty) stdin.setRawMode(true); // 原始模式下终端不回显
    stdin.setEncoding('utf8');
    let buf = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      if (hidden && tty) stdin.setRawMode(false);
      stdin.pause();
      resolve(buf);
    };
    const onData = chunk => {
      pending += chunk;
      const line = takePending();
      const take = line ?? pending;
      if (line === null) pending = '';
      for (const ch of take) {
        if (ch === '\u0003') {
          process.stdout.write('^C\n');
          process.exit(130);
        }
        if (ch === '\u0008' || ch === '\u007f') buf = buf.slice(0, -1); // 退格
        else buf += ch;
      }
      if (line !== null) finish();
    };
    const onEnd = () => {
      // 输入流结束了：最后一行可能没有换行符，剩下的就是它
      buf += pending;
      pending = '';
      finish();
    };
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });

const ask = async (prompt, opts) => {
  process.stdout.write(prompt);
  const answer = (await readLine(opts)).trim();
  if (opts?.hidden) process.stdout.write('\n');
  return answer;
};

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'login') {
    if (SITE.passwordLogin && !auth.hasCredentials()) {
      console.log(`${SITE.name}用账号密码登录。在这里输入一次，以后会记住；密码输入时不显示。`);
      console.log('不想在这里输就直接回车，改用浏览器登录（或调用登录工具的 manual 模式弹窗登录）。\n');
      const user = await ask('账号：');
      if (user) {
        const pass = await ask('密码：', { hidden: true });
        if (pass) auth.saveAccount({ user, pass });
        else console.log('没有输入密码：没有保存账号，这次改用浏览器登录。\n');
      } else console.log('没有输入账号：改用浏览器登录。\n');
    }
    const me = await auth.login({ fresh: true }).catch(e => ({ loggedIn: false, reason: e.message }));
    if (me.loggedIn) console.log('✅ 登录成功，登录态已保存');
    else if (/账号密码登录没有通过/.test(me.reason) && !process.env.SITE_LOGIN_USER) {
      auth.forgetAccount(); // 密码不对：不留着错的那份，下次重新输
      console.log(`❌ ${me.reason}\n已清掉保存的账号。重新运行  node cli.mjs login  再输一次。`);
    } else console.log(`❌ 没登上：${me.reason}`);
    return me.loggedIn ? 0 : 1;
  }
  if (cmd === 'logout') {
    auth.logout();
    console.log('已忘掉本机保存的登录态和账号。');
    return 0;
  }
  if (cmd === 'whoami') {
    const me = await auth.ensureSession();
    console.log(me.loggedIn ? `✅ 已登录${me.autoRelogin ? '（刚自动重登）' : ''}` : `❌ 未登录：${me.reason}`);
    return me.loggedIn ? 0 : 1;
  }
  if (cmd === 'get') {
    const p = rest[0];
    if (!p) {
      console.log(USAGE);
      return 1;
    }
    const method = (val(rest, 'method') || 'GET').toUpperCase();
    const opts = {
      method,
      params: pairs(val(rest, 'query')),
      json: val(rest, 'json') ? JSON.parse(val(rest, 'json')) : undefined,
      form: val(rest, 'form') ? pairs(val(rest, 'form')) : undefined,
      maxRedirects: 5,
    };
    try {
      if (has(rest, 'no-relogin')) {
        // 只带上保存的登录态原样请求：不探活、不重登，站点返回什么就打印什么（挑探活请求、看没登录时的返回用）
        auth.loadSession();
        opts.raw = true;
        opts.skipAuthStatus = true;
      } else await auth.ensureSession(); // 新进程里内存是空的：这里会载入保存的登录态，失效才重新登录
      const r = await (has(rest, 'no-relogin') ? fetchPage(p, opts) : fetchPageAuth(p, opts));
      const raw = await r.text();
      console.log(`${method} ${p} → HTTP ${r.status} ｜ 最终地址 ${r.url.href} ｜ ${r.headers.get('content-type') || '类型未知'} ｜ 共 ${raw.length} 字`);
      const around = val(rest, 'around');
      if (around) {
        let i = -1;
        let n = 0;
        while ((i = raw.indexOf(around, i + 1)) !== -1 && n++ < 5) console.log(`--- 第 ${i + 1} 字附近\n${raw.slice(Math.max(0, i - 300), i + 300)}`);
      } else if (has(rest, 'html')) console.log(raw.slice(0, Number(val(rest, 'chars') || 3000)));
      else if (has(rest, 'shape') || /^\s*[[{]/.test(raw)) {
        try {
          console.log(shape(parseJson(raw, r.status)));
        } catch {
          console.log(raw.slice(0, 800));
        }
      } else console.log(html2text(raw).slice(0, Number(val(rest, 'chars') || 5000)));
      return 0;
    } catch (e) {
      console.log(`❌ ${e.name}: ${e.message}`);
      return 1;
    }
  }
  console.log(USAGE);
  return cmd ? 1 : 0;
}

const code = await main(process.argv.slice(2)).catch(e => {
  console.log(`❌ ${e.message ?? e}`);
  return 1;
});
// 请求刚结束就强退会撞上网络句柄还在收尾（Windows 上偶发断言崩溃），留一小段时间再退
setTimeout(() => process.exit(code), 150);
