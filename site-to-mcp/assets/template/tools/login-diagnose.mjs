#!/usr/bin/env node
// 登录诊断：登录走不通时，看这个站的探活请求在「没登录 / 已登录」两种情况下各返回什么，
// 再让浏览器代登录把每一步停在哪、凭据几条、探活过没过逐步打印出来。
// 用法：node tools/login-diagnose.mjs
import fs from 'node:fs';
import * as auth from '../lib/auth.mjs';
import { fetchPage, loadCookies, loadStorage } from '../lib/http.mjs';
import { SITE, SESSION_FILE, ACCOUNT_FILE } from '../lib/config.mjs';

const P = SITE.prefix;
let saved = null;
try {
  saved = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
} catch {}
const hasAccount = fs.existsSync(ACCOUNT_FILE);

console.log(`== ${SITE.name} 登录诊断 ==\n`);
console.log('一、站点设定里的登录方式');
console.log(`  探活请求：${SITE.probe.method ?? 'GET'} ${SITE.probe.path}${SITE.probe.loggedIn ? '（站点自己写了判定）' : ''}`);
const creds = auth.credentials();
console.log(`  账号密码接口：${SITE.passwordLogin ? `有（${SITE.passwordLogin.path}），${creds ? (process.env.SITE_LOGIN_USER ? '账号密码来自环境变量' : '账号已保存在登录凭据文件夹') : '但还没有账号：运行 node cli.mjs login 输入一次，现在这条路走不了'}` : '没有（只靠浏览器代登录）'}`);
console.log(`  统一身份门户：${SITE.portal || '没填'}`);
console.log(`  没登录的特征：状态码 ${SITE.authStatus.join('、')}；被送到匹配 ${SITE.loginUrl} 的地址`);
console.log(`  保存的登录态：${saved ? `${(saved.cookies ?? []).length} 条凭据，存于 ${saved.savedAt ?? '未知时间'}` : '还没有'}${hasAccount ? '；账号密码已保存' : ''}\n`);

const show = async label => {
  try {
    const r = await fetchPage(SITE.probe.path, { method: SITE.probe.method ?? 'GET', params: SITE.probe.params, form: SITE.probe.form, json: SITE.probe.json, maxRedirects: 5, raw: true, skipAuthStatus: true });
    const t = await r.text();
    console.log(`  HTTP ${r.status} ｜ 最终地址 ${r.url.href} ｜ ${r.headers.get('content-type') || '类型未知'} ｜ ${t.length} 字`);
    console.log(`  开头：${t.slice(0, 200).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`  请求没发成：${e.message}`);
  }
};

console.log('二、探活请求在各状态下的返回');
console.log('【没登录时】');
loadCookies([]);
loadStorage(null);
await show();
console.log('【带着保存的登录态】');
auth.loadSession();
await show();
try {
  console.log(`  判定：${(await auth.whoami()) ? '已登录' : '没登录'}\n`);
} catch (e) {
  console.log(`  判定：请求出错（${e.message}）\n`);
}
console.log('  对照上面两段：已登录和没登录的返回必须分得清（状态码、最终地址或信封不同），否则探活判不了，换一个「没登录一定会露馅」的请求。');

if (SITE.passwordLogin && creds) {
  console.log('\n三、账号密码接口登录（重新登一次）');
  try {
    await auth.login({ fresh: true });
    console.log('✅ 账号密码接口登录是通的，登录态已更新保存。');
  } catch (e) {
    console.log(`❌ ${e.message}`);
    if (/账号密码登录没有通过/.test(e.message)) console.log('   账号或密码不对：运行  node cli.mjs login  重新输入。');
  }
} else {
  console.log('\n三、浏览器代登录（自动模式，逐步输出）');
  try {
    await auth.diagnose();
    console.log('\n✅ 自动登录是通的。刚才登录失败，多半是失败后的冷却时间（一分钟）没过，稍后再试。');
  } catch (e) {
    console.log(`\n❌ ${e.message}`);
  }
}

console.log('\n四、接下来');
console.log(`  • 浏览器停在登录页、要输账号密码或扫码：这个站得人亲自登录，调用 ${P}_login(mode="manual") 弹窗登一次；`);
console.log('    有账号密码登录接口的话，把它填进站点设定的 passwordLogin，再运行 node cli.mjs login 输入一次账号（之后全自动）');
console.log(`  • 账号密码接口登录没通过：看上面的原话（账号或密码不对、接口地址变了）；运行  node cli.mjs logout  后重新  node cli.mjs login`);
console.log('  • 提示浏览器拦下了页面对本机程序的请求：站点前面的统一身份门户要填进站点设定的 portal');
console.log(`  • 页面根本打不开：检查网络和代理软件，或把 ${new URL(SITE.base).hostname} 加进代理软件的直连名单`);
setTimeout(() => process.exit(0), 200);
