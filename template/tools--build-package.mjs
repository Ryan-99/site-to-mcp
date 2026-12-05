#!/usr/bin/env node
// 打安装包：程序（连同依赖）+ 安装脚本 + 给 Agent 的安装说明 → 一个 zip，发给别人的 Agent 就能装。
// 用法：node tools/build-package.mjs [--out <zip 文件>] [--skill <要一起装的技能目录>]…
//   --skill   把一个配套技能（如教 Agent 怎么用这个站的技能）一起打进去，安装时放进 ~/.agents/skills
// 打包前先查一遍：没替换的占位符、本机的个人信息路径、像密码令牌的写死内容——查到就不打，列出来先改。
// 不带登录凭据（auth）、下载目录和日志。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { SITE } from '../lib/config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const all = f =>
  argv.flatMap((a, i) => {
    if (a !== f && !a.startsWith(`${f}=`)) return [];
    return [a === f ? argv[i + 1] : a.slice(f.length + 1)];
  });
const skills = all('--skill').filter(Boolean);
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const pkgName = `${SITE.prefix}-mcp`;
const out = all('--out')[0] ?? path.join(os.homedir(), 'Downloads', `${pkgName}-${version}.zip`);

// ---------- 打包前的检查 ----------
// 先跑静态检查：站点设定和专用工具有一定要改的问题时不打包
{
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.join(root, 'tools', 'lint.mjs')], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.log(r.stdout);
    console.log('打包前检查没过：先按上面静态检查的提示改完（node tools/lint.mjs 可单独再查）。');
    process.exit(1);
  }
}
const problems = [];
const SKIP_DIRS = new Set(['auth', 'download', '.mimosa', '.cache', '.git', 'node_modules']);
const sourceFiles = [];
const walkSource = (dir, rel = '') => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = `${rel}${e.name}`;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkSource(path.join(dir, e.name), `${r}/`);
      continue;
    }
    if (/\.(mjs|json|md|txt|cmd)$/i.test(e.name) && !['package-lock.json', 'build-package.mjs'].includes(e.name)) sourceFiles.push({ full: path.join(dir, e.name), rel: r });
  }
};
walkSource(root);
const home = os.homedir();
const user = path.basename(home);
const homeRe = new RegExp(
  [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\'), `Users[\\\\/]+${user}`, `home/${user}`].map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
);
const SECRET = /(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"\s]{6,}['"]/i;
for (const f of sourceFiles) {
  const lines = fs.readFileSync(f.full, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/__(PREFIX|TITLE|BASE|HOST)__/.test(line)) problems.push(`${f.rel}:${i + 1} 还有没替换的占位符（用 node <技能>/scripts/init.mjs 新建的项目不会这样）`);
    if (homeRe.test(line)) problems.push(`${f.rel}:${i + 1} 带着本机的个人信息路径：换成 os.homedir() 或环境变量`);
    if (SECRET.test(line) && !['tools/offline.mjs', 'tools/lint.mjs'].includes(f.rel)) problems.push(`${f.rel}:${i + 1} 像是写死的密码或令牌：改从环境变量读`); // offline.mjs 里的是核对用的假数据
  });
}
if (!fs.existsSync(path.join(root, 'node_modules', '@modelcontextprotocol', 'sdk'))) problems.push('还没有装依赖：先在项目目录运行 npm install');
for (const s of skills) if (!fs.existsSync(path.join(s, 'SKILL.md'))) problems.push(`不是技能目录（没有 SKILL.md）：${s}`);
if (problems.length) {
  console.log('打包前检查没过，先改这几处：');
  for (const p of [...new Set(problems)]) console.log(`  ${p}`);
  process.exit(1);
}

// ---------- 收集文件 ----------
const picked = [];
const add = (full, name) => picked.push({ name, data: fs.readFileSync(full), mtime: fs.statSync(full).mtime });
// 程序目录：不带你自己的登录凭据、下载目录、日志和工具的快捷方式；安装脚本放在包的根目录，程序目录里不再放一份
const SKIP = new Set(['auth', 'download', '.mimosa', '.cache', '.git', '.bin', 'installer']);
const SKIP_FILE = n => n.endsWith('.log') || n === '.gitignore' || n === 'build-package.mjs';
const walk = (dir, prefix) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) walk(path.join(dir, e.name), `${prefix}${e.name}/`);
    } else if (!SKIP_FILE(e.name)) add(path.join(dir, e.name), `${prefix}${e.name}`);
  }
};
walk(root, `${pkgName}/`);
for (const s of skills) walk(s, `skills/${path.basename(s)}/`);
walk(path.join(root, 'installer'), '');

// ---------- 写 zip（文件名按 UTF-8 存，中文名在别的电脑上不乱码）----------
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
const dosDateTime = d => ({ time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() });

const local = [];
const central = [];
let offset = 0;
let raw = 0;
for (const f of picked) {
  const name = Buffer.from(f.name, 'utf8');
  const packed = zlib.deflateRawSync(f.data, { level: 6 });
  const blob = packed.length < f.data.length ? packed : f.data;
  const method = blob === packed ? 8 : 0;
  const crc = crc32(f.data);
  const { time, date } = dosDateTime(f.mtime);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(0x0800, 6);
  lh.writeUInt16LE(method, 8);
  lh.writeUInt16LE(time, 10);
  lh.writeUInt16LE(date, 12);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(blob.length, 18);
  lh.writeUInt32LE(f.data.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50);
  ch.writeUInt16LE(20, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(method, 10);
  ch.writeUInt16LE(time, 12);
  ch.writeUInt16LE(date, 14);
  ch.writeUInt32LE(crc, 16);
  ch.writeUInt32LE(blob.length, 20);
  ch.writeUInt32LE(f.data.length, 24);
  ch.writeUInt16LE(name.length, 28);
  ch.writeUInt32LE(offset, 42);
  local.push(lh, name, blob);
  central.push(ch, name);
  offset += lh.length + name.length + blob.length;
  raw += f.data.length;
}
const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50);
end.writeUInt16LE(picked.length, 8);
end.writeUInt16LE(picked.length, 10);
end.writeUInt32LE(cd.length, 12);
end.writeUInt32LE(offset, 16);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([...local, cd, end]));
const size = fs.statSync(out).size;
console.log(`已打包：${out}`);
console.log(`${SITE.name} ${pkgName} v${version}：共 ${picked.length} 个文件，解压后 ${(raw / 1048576).toFixed(1)}MB，压缩包 ${(size / 1048576).toFixed(1)}MB`);
console.log(`打包前检查通过：没有占位符、本机路径和写死的密码。没带登录凭据、下载目录和日志。`);
console.log(`包的根目录是 安装说明.md（给 Agent 看的）和 install.mjs。把 zip 发给别人，让他对他的 Agent 说「把这个压缩包里的工具装上」即可。`);
console.log(`发之前自己先验一遍：解压到一处空目录，运行  node install.mjs --home <空目录> --appdata <空目录> --dir <空目录>\\app  走完整安装（不动本机真实的客户端配置），再运行  node install.mjs --uninstall --home <空目录> --appdata <空目录> --dir <空目录>\\app  收尾。`);
