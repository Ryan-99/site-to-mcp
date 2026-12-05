#!/usr/bin/env node
// 一键安装：把这个工具装到这台电脑、登记进已装的 Agent 客户端、最后自检。
// 用法：压缩包解压后，在解压目录运行 node install.mjs（步骤和参数说明见同目录的《安装说明.md》，那是写给 Agent 看的）
//   --dir <目录>        安装目录（默认 Windows：%LOCALAPPDATA%\<前缀>-mcp；macOS：~/Library/Application Support/<前缀>-mcp；Linux：~/.local/share/<前缀>-mcp）
//   --home <目录>       把这个目录当作用户主目录（验证安装包时用）
//   --appdata <目录>    代替 %APPDATA% 和 %LOCALAPPDATA%（验证安装包时用）
//   --client a,b        只登记进这几家（默认所有已装的）
//   --no-register       只装文件，不改任何客户端的配置
//   --skills <目录>     技能目录（默认 <主目录>\.agents\skills）
//   --selfcheck         只跑自检
//   --uninstall         卸载：移除登记、删除程序和随包的技能（保留登录凭据和操作记录）
//   --dry-run           只看会做什么，不动任何东西
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const has = f => argv.includes(f);
// 参数两种写法都认：--name value 和 --name=value
const val = f => {
  const i = argv.indexOf(f);
  if (i !== -1) return argv[i + 1];
  const inline = argv.find(a => a.startsWith(`${f}=`));
  return inline ? inline.slice(f.length + 1) : undefined;
};
const homeArg = val('--home');
const home = homeArg ?? os.homedir();
// 指定了测试用的主目录（--home）时，依赖 %APPDATA% / %LOCALAPPDATA% 的位置也跟着落到那个目录下面：这台电脑真实的配置一个都不碰
const roaming = val('--appdata') ?? (homeArg ? path.join(homeArg, 'AppData', 'Roaming') : process.env.APPDATA);
const localDir = val('--appdata') ?? (homeArg ? path.join(homeArg, 'AppData', 'Local') : process.env.LOCALAPPDATA);
const appdata = homeArg || val('--appdata') ? roaming : undefined; // 测试模式下明确告诉注册器该用哪个位置
const env = { ...process.env, APPDATA: roaming, LOCALAPPDATA: localDir };
// 程序默认装在哪：各系统放「本机程序数据」的惯用位置
const local =
  process.platform === 'win32'
    ? (localDir ?? path.join(home, 'AppData', 'Local'))
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : (homeArg ? null : process.env.XDG_DATA_HOME) || path.join(home, '.local', 'share');
const run = (args, cwd) => spawnSync(process.execPath, args, { stdio: 'inherit', cwd, env });
const versionOf = dir => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
};

// 程序目录：解压包里那个以 -mcp 结尾、里面有 server.mjs 的文件夹
const pkg = fs
  .readdirSync(here, { withFileTypes: true })
  .filter(e => e.isDirectory() && e.name.endsWith('-mcp') && fs.existsSync(path.join(here, e.name, 'server.mjs')))
  .map(e => e.name)[0];
if (!pkg) {
  console.log('安装包不完整（找不到程序文件夹）。重新解压一次完整的压缩包');
  process.exit(1);
}
const pkgDir = path.join(here, pkg);
const { SITE } = await import(pathToFileURL(path.join(pkgDir, 'lib', 'config.mjs')).href);
const KEY = SITE.prefix;
const skillNames = fs.existsSync(path.join(here, 'skills')) ? fs.readdirSync(path.join(here, 'skills')) : [];
const target = {
  dir: val('--dir') ?? path.join(local, `${KEY}-mcp`),
  skills: val('--skills') ?? path.join(home, '.agents', 'skills'),
};
const manifest = path.join(target.dir, 'installed-skills.json');
const say = s => console.log(s);

if (has('--selfcheck')) {
  const script = path.join(target.dir, 'tools', 'selfcheck.mjs');
  if (!fs.existsSync(script)) {
    say(`还没安装（${target.dir} 里没有程序）。先运行 node install.mjs`);
    process.exit(1);
  }
  process.exit(run([script]).status ?? 1);
}

if (has('--uninstall')) {
  say(`卸载${SITE.name}工具\n  程序目录：${target.dir}\n  技能目录：${target.skills}`);
  if (has('--dry-run')) process.exit(0);
  const args = [path.join(target.dir, 'tools', 'register.mjs'), '--remove'];
  if (val('--client')) args.push('--client', val('--client'));
  if (homeArg) args.push('--home', homeArg); // 测试模式原样传给注册器（两种写法它都认）
  if (appdata) args.push('--appdata', appdata);
  if (fs.existsSync(args[0])) run(args);
  else say('  各客户端里没有登记，不用动');
  // 保留登录凭据（auth 文件夹）和操作记录（audit.log）：只删程序文件；目录里装的不是这个工具就不删
  let installedName = null;
  try {
    installedName = JSON.parse(fs.readFileSync(path.join(target.dir, 'package.json'), 'utf8')).name;
  } catch {}
  const ownName = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).name;
  if (fs.existsSync(target.dir) && installedName !== ownName) say(`  ${target.dir} 里装的不是这个工具，没有删任何文件`);
  else if (fs.existsSync(target.dir)) {
    let installed = [];
    try {
      installed = JSON.parse(fs.readFileSync(manifest, 'utf8')).skills ?? [];
    } catch {}
    for (const name of fs.readdirSync(target.dir)) {
      if (name === 'auth' || name === 'audit.log' || name === 'backup') continue;
      fs.rmSync(path.join(target.dir, name), { recursive: true, force: true });
    }
    for (const name of installed) fs.rmSync(path.join(target.skills, name), { recursive: true, force: true });
    say(`  已删除程序文件${installed.length ? `和随包的技能（${installed.join('、')}）` : ''}，保留登录凭据和操作记录`);
  }
  say('卸载完成。');
  process.exit(0);
}

say(`安装${SITE.name}工具（${KEY}-mcp）${skillNames.length ? `和配套技能（${skillNames.join('、')}）` : ''}`);
say(`  程序目录：${target.dir}${fs.existsSync(target.dir) ? `（已有版本 ${versionOf(target.dir) ?? '未知'}，将覆盖程序文件、保留登录凭据和操作记录）` : ''}`);
if (skillNames.length) say(`  技能目录：${target.skills}`);
say(`  登记进 Agent 客户端：${has('--no-register') ? '按要求跳过' : val('--client') ? val('--client') : '电脑上已装的各家'}`);
if (homeArg) say(`  ⚠ 测试模式：把 ${home} 当作用户主目录，这台电脑真实的客户端配置不会被动`);
if (has('--dry-run')) {
  say('（只是预演，没有动任何东西）');
  process.exit(0);
}

// 1. 运行环境
const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  say(`\n没装成：这台电脑的 Node.js 是 ${process.versions.node}，太旧。请先装 Node.js 20 或更新的长期支持版（https://nodejs.org/），装完重新运行。`);
  process.exit(1);
}
say(`\n① 运行环境：Node.js ${process.versions.node}  ✓`);

// 2. 安装文件
// 升级时先清掉旧版本的程序文件（旧版本有、新版本删掉的文件不该留着），只留登录凭据、操作记录和备份
const KEEP = new Set(['auth', 'audit.log', 'backup', 'installed-skills.json']);
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
const backedUp = [];
try {
  let ours = [];
  try {
    ours = JSON.parse(fs.readFileSync(manifest, 'utf8')).skills ?? [];
  } catch {}
  fs.mkdirSync(target.dir, { recursive: true });
  // 只清理装着这个工具的目录：指定的安装目录里是别的东西时停下，绝不去删
  const existing = fs.readdirSync(target.dir).filter(n => !KEEP.has(n));
  const ownName = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).name;
  let installedName = null;
  try {
    installedName = JSON.parse(fs.readFileSync(path.join(target.dir, 'package.json'), 'utf8')).name;
  } catch {}
  if (existing.length && installedName !== ownName) {
    say(`\n没装成：安装目录 ${target.dir} 里已经有别的东西（不是这个工具的旧版本），为了不误删，停下了。换一个空目录：node install.mjs --dir <空目录>`);
    process.exit(1);
  }
  for (const name of existing) fs.rmSync(path.join(target.dir, name), { recursive: true, force: true });
  fs.cpSync(pkgDir, target.dir, { recursive: true });
  for (const name of skillNames) {
    const to = path.join(target.skills, name);
    // 技能目录里已经有同名的、又不是上次随这个包装进去的：先挪到程序目录的 backup 里，不直接删掉别人的东西
    if (fs.existsSync(to) && !ours.includes(name)) {
      const keep = path.join(target.dir, 'backup', 'skills', `${name}-${stamp}`);
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.cpSync(to, keep, { recursive: true });
      backedUp.push(keep);
    }
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(path.join(here, 'skills', name), to, { recursive: true });
  }
  if (skillNames.length) fs.writeFileSync(manifest, JSON.stringify({ skills: skillNames }, null, 2));
} catch (e) {
  say(`\n没装成：复制文件时出错（${e.message}）。关掉正在运行的 Agent 客户端后重新运行；还不行就把安装目录换一个：node install.mjs --dir <别的目录>`);
  process.exit(1);
}
say(`② 安装文件：程序 ${versionOf(pkgDir)}${skillNames.length ? `、技能 ${skillNames.join('、')}` : ''} 已就位  ✓`);
for (const b of backedUp) say(`   原来同名的技能已备份到 ${b}`);

// 3. 登记进 Agent 客户端（注册器会先握手自检，没过就不写任何配置）
if (has('--no-register')) say('③ 登记进 Agent 客户端：按要求跳过');
else {
  say('③ 登记进 Agent 客户端：');
  const args = [path.join(target.dir, 'tools', 'register.mjs'), '--install', '--quiet'];
  if (val('--client')) args.push('--client', val('--client'));
  if (homeArg) args.push('--home', homeArg); // 测试模式原样传给注册器（两种写法它都认）
  if (appdata) args.push('--appdata', appdata);
  const r = run(args);
  if (r.status !== 0) say('   没有登记成（看上面的原因）。也可以先不管，程序文件已经装好；处理完再运行  node tools\\register.mjs --install');
}

// 4. 自检
say('\n④ 最后做一遍自检：\n');
const check = run([path.join(target.dir, 'tools', 'selfcheck.mjs')]);
say(check.status === 0 ? '\n装好了。' : '\n程序文件已装好，自检有没过的项：按上面每项的「怎么办」处理，或把输出发给维护者。');
process.exit(check.status === 0 ? 0 : 1);
