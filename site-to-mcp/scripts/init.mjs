#!/usr/bin/env node
// 从底座起一个新项目：复制 assets/template 到目标目录，把站点名、前缀、根地址填进去，装依赖。
// 用法：node init.mjs <目标目录> --name <工具名前缀> --title <站点显示名> --base <站点根地址> [--no-login] [--no-install]
//   --name   只用小写字母、数字、下划线（工具会叫 <name>_get、<name>_links……）；省略时取目标目录名
//   --base   站点根地址；系统挂在子路径下时带上路径（https://x.com/jira）
//   --no-login   这个站不用登录（公开网站、文档站）
//   --no-install  不装依赖（离线或想自己装的时候用）
// 目标目录已存在且里面有东西时拒绝执行，不覆盖。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const template = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'template');
const argv = process.argv.slice(2);
const val = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
const FLAGS_WITH_VALUE = ['--name', '--title', '--base'];
const target = argv.find((a, i) => !a.startsWith('--') && !FLAGS_WITH_VALUE.includes(argv[i - 1]));
const baseArg = val('--base');
if (!target || !baseArg) {
  console.log('用法：node init.mjs <目标目录> --base <站点根地址> [--name <工具名前缀>] [--title <站点显示名>] [--no-login] [--no-install]');
  process.exit(2);
}
let base;
let host;
try {
  const u = new URL(baseArg);
  if (!/^https?:$/.test(u.protocol) || u.search || u.hash) throw new Error();
  host = u.host;
  // 可以带子路径（系统挂在 https://x.com/jira 这样的路径下）；末尾的斜杠去掉
  base = u.origin + u.pathname.replace(/\/+$/, '');
} catch {
  console.log(`站点根地址要写成 https://主机 或 https://主机/路径 这样（不带参数、#）：${baseArg}`);
  process.exit(2);
}
const dirName = path.basename(path.resolve(target));
const prefix = (val('--name') ?? dirName).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
if (!/^[a-z][a-z0-9_]*$/.test(prefix)) {
  console.log(`工具名前缀要用小写字母开头，只含小写字母、数字、下划线：${prefix}`);
  process.exit(2);
}
const title = val('--title') ?? dirName;
const esc = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

if (fs.existsSync(target) && fs.readdirSync(target).length) {
  console.log(`目标目录里已经有东西，不覆盖：${path.resolve(target)}\n换一个目录，或先把里面的东西清掉。`);
  process.exit(1);
}
const replace = { __PREFIX__: prefix, __TITLE__: esc(title), __BASE__: base, __HOST__: host };
const TEXT = /\.(mjs|json|md|txt|cmd|gitignore)$/i;
let count = 0;
const copy = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) {
      copy(src, dst);
      continue;
    }
    if (TEXT.test(e.name)) {
      fs.writeFileSync(dst, fs.readFileSync(src, 'utf8').replace(/__PREFIX__|__TITLE__|__BASE__|__HOST__/g, k => replace[k]));
    } else fs.copyFileSync(src, dst);
    count++;
  }
};
copy(template, path.resolve(target));
const noLogin = argv.includes('--no-login');
if (noLogin) {
  const configFile = path.resolve(target, 'lib', 'config.mjs');
  const text = fs.readFileSync(configFile, 'utf8');
  if (!text.includes('  noLogin: false,')) {
    console.log('底座模板里没找到「noLogin: false,」这一行，没能在站点设定里标记免登录。手动到 lib/config.mjs 里把 noLogin 改成 true');
    process.exit(1);
  }
  fs.writeFileSync(configFile, text.replace('  noLogin: false,', '  noLogin: true,'));
}
console.log(`已生成 ${title} 的项目：${path.resolve(target)}（${count} 个文件，工具名前缀 ${prefix}，站点 ${base}${noLogin ? '，不用登录' : ''}）`);

if (!argv.includes('--no-install')) {
  console.log('\n安装依赖（只装到这个目录里）…');
  // 优先用和当前 node 配套的 npm（免掉在 Windows 上走 shell 拼命令）；找不到再退回命令行里的 npm
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const r = fs.existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit', cwd: path.resolve(target) })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit', shell: process.platform === 'win32', cwd: path.resolve(target) });
  if (r.status !== 0) {
    console.log('\n依赖没装上：到项目目录里手动跑一次 npm install；或先检查网络和 npm 的源。');
    process.exit(1);
  }
}
console.log('\n接下来：');
console.log(noLogin ? '  1. 打开 lib/config.mjs，核对 home（入口页）和 hosts' : '  1. 打开 lib/config.mjs，按注释把探活地址（probe）和登录方式填好');
console.log('  2. node tools/selfcheck.mjs        自检：环境、浏览器、登录');
console.log('  3. node tools/mcp-check.mjs        以客户端方式把工具都调一遍');
console.log('  4. 站点专用的工具写在 lib/site.mjs（里面有读和写的例子）');
