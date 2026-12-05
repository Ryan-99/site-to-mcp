#!/usr/bin/env node
// 多客户端注册器：自检 → 各客户端体检 → 注册 / 移除（单文件零依赖，Windows / macOS / Linux 通用）
//   node tools/register.mjs                        自检（握手 + 列工具）+ 各客户端体检矩阵 + 打印注册片段
//   node tools/register.mjs --install              自检通过后注册进所有「已安装」的客户端（逐个自动备份原配置）
//   node tools/register.mjs --install --client zcode,cursor   只注册指定客户端
//   node tools/register.mjs --remove [--client …]  移除注册
//   --home <目录>   把这个目录当作用户主目录（验证安装包时用）
//   --appdata <目录> 代替 %APPDATA%（验证安装包时用）
//   --no-check      跳过握手自检
//   --force         同名的登记属于别的程序时也替换（默认不动它，并提示换前缀）
//
// 「注册了但 MCP 拉不起来」多半是这三种：
//   ① command 写了裸的 "node"：桌面客户端的 PATH 和终端不一样，找不到 → 这里一律写 node 的绝对路径
//   ② 条目的形状不合这家客户端的要求（ZCode 必须显式 type:"stdio"，多个不认识的键会整条被丢掉）→ 写之前按各家的规矩检查
//   ③ 同一份配置里别的段坏了，整份配置读不出来 → 体检时会报「配置文件解析失败」
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE } from '../lib/config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverJs = path.join(root, 'server.mjs');
const serverJsSlash = serverJs.replaceAll('\\', '/');
const nodeExe = process.execPath;
const KEY = SITE.prefix;

const args = process.argv.slice(2);
const has = f => args.includes(f);
// 参数两种写法都认：--home <目录> 和 --home=<目录>（安装器传的是后一种；认错的话会去改真实的主目录，出过这事）
const val = f => {
  const i = args.indexOf(f);
  if (i !== -1) return args[i + 1];
  const inline = args.find(a => a.startsWith(`${f}=`));
  return inline ? inline.slice(f.length + 1) : undefined;
};
const wanted = val('--client')
  ?.split(',')
  .map(s => s.trim())
  .filter(Boolean);
const doInstall = has('--install');
const doRemove = has('--remove');
const noCheck = has('--no-check');
const realHome = os.homedir();
const realAppdata = process.env.APPDATA;
const home = val('--home') ?? realHome;
// 指定了测试用的主目录时，依赖 %APPDATA% 的那两家（VS Code、Claude Desktop）也跟着落到那个目录下面，绝不去碰真实的位置
const appdata = val('--appdata') ?? (val('--home') ? path.join(home, 'AppData', 'Roaming') : realAppdata);
if (val('--home') !== undefined && !val('--home')) {
  console.log('--home 后面要跟一个目录');
  process.exit(1);
}
const sandboxed = home !== realHome; // 只动指定的目录，不碰这台电脑真实的客户端配置

const tilde = p => String(p).replace(home, '~');
// 备份原配置；同一个文件只留最近 3 份备份，免得每装一次就多一份
const KEEP_BACKUPS = 3;
const backupFile = p => {
  const backup = `${p}.bak-${new Date().toISOString().replaceAll(':', '').replaceAll('-', '').replace('.', '').slice(0, 18)}`;
  fs.copyFileSync(p, backup);
  const dir = path.dirname(p);
  const base = path.basename(p);
  const old = fs
    .readdirSync(dir)
    .filter(f => f.startsWith(`${base}.bak-`))
    .sort()
    .reverse()
    .slice(KEEP_BACKUPS);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return backup;
};
// 先写临时文件再改名：客户端正在读这个文件时也不会读到写了一半的内容
const writeAtomic = (p, text) => {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
};

// ---------- JSON 读写（保序、写后回读）----------
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = p => cfg => {
  writeAtomic(p, JSON.stringify(cfg, null, 2) + '\n');
  readJson(p); // 写后回读：保证落盘的是合法 JSON
};

// 同名登记指向的是不是「同一个工具」：它的程序目录里 package.json 的名字和这个一样（升级、挪过位置都算）
const ownName = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
const force = has('--force');
function foreignOwner(entryArgs) {
  const target = Array.isArray(entryArgs) ? entryArgs[0] : null;
  if (!target || path.resolve(String(target)) === path.resolve(serverJs)) return null;
  try {
    const name = JSON.parse(fs.readFileSync(path.join(path.dirname(String(target)), 'package.json'), 'utf8')).name;
    return name === ownName ? null : `${target}（${name}）`;
  } catch {
    return fs.existsSync(String(target)) ? String(target) : null; // 原来那个程序已经不在了：当作残留，直接替换
  }
}

// 注册时要带的环境变量（站点设定里的 env）；没有就不带 env 这一项
const ENV = Object.fromEntries(Object.entries(SITE.env ?? {}).map(([k, v]) => [k, String(v)]));
const withEnv = entry => (Object.keys(ENV).length ? { ...entry, env: ENV } : entry);
const stdio = extra => withEnv({ type: 'stdio', command: nodeExe, args: [serverJs], ...extra });

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const K = escapeRe(KEY);

// ---------- 客户端适配表 ----------
// entry() 是这家客户端的条目形状；allowKeys 是它认识的键（体检用）；notes 一句话说明
const CLIENTS = [
  {
    id: 'zcode',
    name: 'ZCode',
    detect: () => fs.existsSync(path.join(home, '.zcode')),
    configPath: () => path.join(home, '.zcode', 'cli', 'config.json'),
    requireType: true,
    allowKeys: ['type', 'command', 'args', 'env', 'cwd', 'enabled', 'timeoutMs'],
    notes: '用户级配置 mcp.servers；改了配置文件会自动生效，新开会话即可用',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcp?.servers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcp ??= {};
      cfg.mcp.servers ??= {};
      cfg.mcp.servers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcp?.servers?.[KEY];
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    detect: () => fs.existsSync(path.join(home, '.claude')) || fs.existsSync(path.join(home, '.claude.json')),
    configPath: () => path.join(home, '.claude.json'),
    requireType: false,
    allowKeys: ['type', 'command', 'args', 'env'],
    notes: '~/.claude.json 顶层的 mcpServers（用户级，所有项目可用）',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    detect: () => fs.existsSync(path.join(home, '.cursor')),
    configPath: () => path.join(home, '.cursor', 'mcp.json'),
    requireType: false,
    allowKeys: ['type', 'command', 'args', 'env', 'envFile'],
    notes: '~/.cursor/mcp.json 的 mcpServers（type 写 stdio）',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    kind: 'toml',
    detect: () => fs.existsSync(path.join(home, '.codex', 'config.toml')),
    configPath: () => path.join(home, '.codex', 'config.toml'),
    allowKeys: [],
    notes: 'config.toml 的 [mcp_servers.<名字>]；路径用单引号字面量加正斜杠，免转义',
    // Codex 的条目只有 command / args / env 这几项（不认 type），多写的键可能让整份配置读不出来
    entryText: () =>
      [
        `[mcp_servers.${KEY}]`,
        `command = '${nodeExe.replaceAll('\\', '/')}'`,
        `args = ["${serverJsSlash}"]`,
        ...(Object.keys(ENV).length ? ['', `[mcp_servers.${KEY}.env]`, ...Object.entries(ENV).map(([k, v]) => `${k} = ${JSON.stringify(v)}`)] : []),
      ].join('\n'),
    // 粗解析：找出本节并检查关键行（完整解析 TOML 对体检是杀鸡用牛刀）
    getStatus: p => {
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
      const start = lines.findIndex(l => new RegExp(`^\\s*\\[mcp_servers\\.${K}\\]`).test(l));
      if (start < 0) return { registered: false };
      const end = lines.findIndex((l, i) => i > start && /^\s*\[(?!mcp_servers\.)/.test(l));
      const block = lines.slice(start, end < 0 ? lines.length : end).join('\n');
      const problems = [];
      if (!/command\s*=\s*['"]/.test(block)) problems.push('缺 command');
      if (!/args\s*=\s*\[/.test(block)) problems.push('缺 args');
      if (/command\s*=\s*"/.test(block) && block.includes('\\')) problems.push('双引号字符串里的反斜杠是转义前缀，路径会被读坏');
      if (/^\s*type\s*=/m.test(block)) problems.push('多了 type 这一项（旧版本写的，Codex 不认），重新运行 --install 更新');
      const args = /args\s*=\s*\[\s*"([^"]*)"/.exec(block)?.[1];
      return { registered: true, problems, args: args ? [args] : null };
    },
    // 从节头吃到自己子表结束，整段替换或移除
    tomlReplace: (text, replacement) => {
      const lines = text.split(/\r?\n/);
      const own = new RegExp(`^\\s*\\[mcp_servers\\.${K}(\\]|\\.)`);
      const start = lines.findIndex(l => new RegExp(`^\\s*\\[mcp_servers\\.${K}\\]`).test(l));
      if (start >= 0) {
        let end = lines.length;
        for (let i = start + 1; i < lines.length; i++) {
          if (/^\s*\[/.test(lines[i]) && !own.test(lines[i])) {
            end = i;
            break;
          }
        }
        lines.splice(start, end - start);
      }
      const out = replacement == null ? lines : [...lines, '', replacement].flat();
      return out.filter((l, i) => !(l.trim() === '' && out[i - 1]?.trim() === '')).join('\n');
    },
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    detect: () => fs.existsSync(path.join(home, '.codeium', 'windsurf')),
    configPath: () => path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    requireType: false,
    allowKeys: ['command', 'args', 'env', 'type', 'serverUrl'],
    notes: 'mcp_config.json 的 mcpServers',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    detect: () => !!claudeDesktopPath() && fs.existsSync(path.dirname(claudeDesktopPath())),
    configPath: () => claudeDesktopPath(),
    requireType: false,
    allowKeys: ['command', 'args', 'env'],
    notes: 'claude_desktop_config.json 的 mcpServers（没有 type 字段）',
    entry: () => withEnv({ command: nodeExe, args: [serverJs] }),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
  {
    id: 'vscode',
    name: 'VS Code（Copilot 的 MCP）',
    detect: () => !!vscodeUserDir(),
    configPath: () => path.join(vscodeUserDir() ?? '', 'mcp.json'),
    requireType: true,
    allowKeys: ['type', 'command', 'args', 'env'],
    notes: '用户级 mcp.json 的 servers 键（VS Code 1.99 起）',
    entry: () => stdio(),
    getEntry: cfg => cfg?.servers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.servers ??= {};
      cfg.servers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.servers?.[KEY];
    },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    detect: () => fs.existsSync(path.join(home, '.gemini')),
    configPath: () => path.join(home, '.gemini', 'settings.json'),
    requireType: false,
    allowKeys: ['command', 'args', 'env', 'trust', 'timeout', 'url'],
    notes: 'settings.json 的 mcpServers',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
  {
    id: 'agents-generic',
    name: '通用 ~/.agents/mcp.json',
    detect: () => fs.existsSync(path.join(home, '.agents')),
    configPath: () => path.join(home, '.agents', 'mcp.json'),
    requireType: true,
    allowKeys: ['type', 'command', 'args', 'env', 'cwd'],
    notes: '多家客户端共用的通用位置；同机上另有自己的配置时，以各自的为准',
    entry: () => stdio(),
    getEntry: cfg => cfg?.mcpServers?.[KEY],
    setEntry: (cfg, e) => {
      cfg.mcpServers ??= {};
      cfg.mcpServers[KEY] = e;
    },
    delEntry: cfg => {
      delete cfg?.mcpServers?.[KEY];
    },
  },
];

function claudeDesktopPath() {
  if (process.platform === 'win32') return appdata ? path.join(appdata, 'Claude', 'claude_desktop_config.json') : null;
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return null;
}
function vscodeUserDir() {
  if (process.platform === 'win32') return appdata ? path.join(appdata, 'Code', 'User') : null;
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User');
  return path.join(home, '.config', 'Code', 'User');
}

const selected = CLIENTS.filter(c => !wanted || wanted.includes(c.id));
if (wanted?.some(w => !CLIENTS.some(c => c.id === w))) {
  console.log(`不认识的客户端：${wanted.filter(w => !CLIENTS.some(c => c.id === w)).join('、')}。可选：${CLIENTS.map(c => c.id).join('、')}`);
  process.exit(1);
}

// ---------- 自检：和客户端一模一样的方式握手 ----------
let bad = 0;
console.log(`== ${SITE.name} 工具自检 ==`);
console.log(`node: ${nodeExe} (v${process.versions.node})  ${process.platform}/${os.arch()}`);
if (Number(process.versions.node.split('.')[0]) < 20) {
  console.log('❌ 需要 Node.js 20 或更新版本');
  process.exit(1);
}
if (!fs.existsSync(serverJs)) {
  console.log(`❌ 找不到 server.mjs：${serverJs}`);
  process.exit(1);
}
console.log(sandboxed ? `用户主目录：${home}（按 --home 指定的测试目录；这台电脑真实的 ${realHome} 不会被动）` : `用户主目录：${home}`);

if (noCheck) console.log('（按要求跳过握手自检）');
else {
  const t0 = Date.now();
  const proc = spawn(nodeExe, [serverJs], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } });
  let buf = '';
  let stderrTail = '';
  const pending = new Map();
  let nextId = 1;
  proc.stdout.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {
        /* 不是 JSON 的行忽略 */
      }
    }
  });
  proc.stderr.on('data', d => {
    stderrTail = (stderrTail + d.toString()).slice(-400);
  });
  const send = msg => proc.stdin.write(JSON.stringify(msg) + '\n');
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
      setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} 等了 30 秒没有回应`));
      }, 30000);
    });
  try {
    const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'register-selfcheck', version: '1.0' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = await rpc('tools/list', {});
    const names = (tools.result?.tools ?? []).map(t => t.name);
    const generic = ['login_status', 'login', 'get', 'links', 'download', 'image'].filter(s => !SITE.noLogin || s !== 'login').map(s => `${KEY}_${s}`);
    const missing = generic.filter(n => !names.includes(n));
    console.log(`✅ 握手成功（${Date.now() - t0} 毫秒）：服务器 ${init.result?.serverInfo?.name} v${init.result?.serverInfo?.version}，共 ${names.length} 个工具`);
    if (missing.length) {
      console.log(`❌ 缺通用工具：${missing.join('、')}`);
      bad = 1;
    }
    if (names.length === generic.length) console.log('提示：还没有站点专用的工具（lib/site.mjs 里只有注释着的例子）。通用工具已经能用，要更好用就照例子补专用的。');
  } catch (e) {
    console.log(`❌ 握手失败：${e.message}`);
    if (stderrTail) console.log(`   服务器输出：${stderrTail}`);
    bad = 1;
  } finally {
    proc.kill();
  }
}

// ---------- 体检矩阵 ----------
console.log('\n== 各客户端现状 ==');
const statuses = new Map();
for (const client of selected) {
  const cfgPath = client.configPath?.();
  const installed = !!client.detect();
  const status = { installed, cfgPath, registered: false, problems: [], fileError: null };
  if (installed && cfgPath) {
    if (client.kind === 'toml') {
      if (fs.existsSync(cfgPath)) {
        try {
          Object.assign(status, client.getStatus(cfgPath));
        } catch (e) {
          status.fileError = `配置文件读取失败：${e.message.slice(0, 120)}`;
        }
      }
    } else {
      let cfg = null;
      try {
        if (fs.existsSync(cfgPath)) cfg = readJson(cfgPath); // 文件不存在 = 客户端装了但还没生成配置，属正常
      } catch (e) {
        status.fileError = `配置文件解析失败（可能是别的段写坏了）：${e.message.slice(0, 120)}`;
      }
      if (cfg) {
        const entry = client.getEntry(cfg);
        if (entry) {
          status.registered = true;
          checkEntry(client, entry, status.problems);
          // 登记的内容和现在这个程序对不上（程序挪过位置、升过级）：提醒重新注册
          if (!status.problems.length && JSON.stringify(entry) !== JSON.stringify(client.entry())) status.problems.push('登记的内容与当前程序不一致（程序挪过位置或升过级），重新运行 --install 更新');
        }
      }
    }
  }
  statuses.set(client.id, status);
  let verdict;
  if (!installed) verdict = '没装，跳过';
  else if (status.fileError) verdict = `🔴 ${status.fileError}`;
  else if (!status.registered) verdict = '没登记';
  else if (status.problems.length === 0) verdict = '🟢 已登记且形状正确';
  else verdict = `🟡 已登记但有隐患：${status.problems.join('；')}`;
  console.log(`【${client.name}】${installed && status.registered ? tilde(cfgPath) + '  ' : ''}${verdict}`);
}

// 条目形状检查：键名白名单来自各家的要求
function checkEntry(client, entry, problems) {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
    problems.push('条目不是对象');
    return;
  }
  for (const k of Object.keys(entry)) if (client.allowKeys.length && !client.allowKeys.includes(k)) problems.push(`多了一个不认识的键「${k}」（严格的客户端会把整条丢掉）`);
  if (client.requireType && entry.type !== 'stdio') problems.push('缺 "type":"stdio"（会被整条静默丢掉）');
  if (typeof entry.command !== 'string' || !entry.command) problems.push('command 必须是一个非空的字符串');
  else if (!path.isAbsolute(entry.command) && !entry.command.includes('/') && !entry.command.includes('\\')) problems.push('command 写的是裸命令名：桌面客户端的 PATH 和终端不一样，可能找不到');
  if (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every(a => typeof a === 'string'))) problems.push('args 必须是字符串数组');
  if (entry.env !== undefined && (typeof entry.env !== 'object' || entry.env === null || Array.isArray(entry.env) || !Object.values(entry.env).every(v => typeof v === 'string'))) {
    problems.push('env 必须是字符串键值对');
  }
}

// ---------- 注册 / 移除 ----------
const targets = selected.filter(c => statuses.get(c.id)?.installed);
if (doRemove) {
  console.log('\n== 移除登记 ==');
  for (const client of targets) {
    const cfgPath = client.configPath();
    try {
      if (client.kind === 'toml') {
        if (!fs.existsSync(cfgPath)) continue;
        const st = client.getStatus(cfgPath);
        if (!st.registered) continue;
        if (!force && st.args && foreignOwner(st.args)) {
          console.log(`⚠ 【${client.name}】「${KEY}」这条登记属于别的程序（${foreignOwner(st.args)}），没有动它；确认要移除就加 --force`);
          continue;
        }
        backupFile(cfgPath);
        writeAtomic(cfgPath, client.tomlReplace(fs.readFileSync(cfgPath, 'utf8'), null));
      } else {
        if (!fs.existsSync(cfgPath)) continue;
        const cfg = readJson(cfgPath);
        const old = client.getEntry(cfg);
        if (!old) continue;
        if (!force && foreignOwner(old.args)) {
          console.log(`⚠ 【${client.name}】「${KEY}」这条登记属于别的程序（${foreignOwner(old.args)}），没有动它；确认要移除就加 --force`);
          continue;
        }
        backupFile(cfgPath);
        client.delEntry(cfg);
        writeJson(cfgPath)(cfg);
      }
      console.log(`✅ 【${client.name}】已移除（原配置备份在同目录）`);
    } catch (e) {
      console.log(`❌ 【${client.name}】移除失败：${e.message}`);
      bad = 1;
    }
  }
} else if (doInstall) {
  if (bad) console.log('\n⚠ 自检没过，没有写入任何配置。先把上面的问题处理掉再注册。');
  else {
    console.log('\n== 登记（写入前自动备份原配置）==');
    let n = 0;
    for (const client of targets) {
      const cfgPath = client.configPath();
      try {
        // 同名的登记已经指向别的项目（两个项目用了同一个前缀）：不悄悄顶掉它
        const existing = client.kind === 'toml' ? (fs.existsSync(cfgPath) ? client.getStatus(cfgPath).args : null) : fs.existsSync(cfgPath) ? client.getEntry(readJson(cfgPath))?.args : null;
        const owner = existing && !force ? foreignOwner(existing) : null;
        if (owner) {
          console.log(`⚠ 【${client.name}】已经有一个叫「${KEY}」的登记，指向别的程序：${owner}。没有动它。两个项目用了同一个前缀时，给其中一个换前缀；确认要替换就加 --force`);
          bad = 1;
          continue;
        }
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        if (fs.existsSync(cfgPath)) backupFile(cfgPath);
        if (client.kind === 'toml') writeAtomic(cfgPath, client.tomlReplace(fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '', client.entryText()));
        else {
          const cfg = fs.existsSync(cfgPath) ? readJson(cfgPath) : {};
          client.setEntry(cfg, client.entry());
          writeJson(cfgPath)(cfg);
        }
        // 写后回读核对
        const again = client.kind === 'toml' ? client.getStatus(cfgPath).registered : !!client.getEntry(readJson(cfgPath));
        if (!again) throw new Error('写后回读没找到刚写的内容');
        n++;
        console.log(`✅ 【${client.name}】已登记  ${tilde(cfgPath)}`);
      } catch (e) {
        console.log(`❌ 【${client.name}】没写成：${e.message}`);
        bad = 1;
      }
    }
    if (n) console.log(`\n共登记 ${n} 家。新开一个会话（桌面客户端重启后）就能用；在这里运行 node tools/mcp-check.mjs 可以先联调一遍。`);
  }
}

// ---------- 没装或没登记的客户端：给出可粘贴的片段 ----------
if (!doRemove) {
  const printOnes = selected.filter(c => !statuses.get(c.id)?.installed || (!doInstall && !statuses.get(c.id)?.registered));
  if (printOnes.length && !has('--quiet')) {
    console.log('\n== 登记片段（手动粘贴用）==');
    for (const client of printOnes) {
      console.log(`\n【${client.name}】${client.kind === 'toml' ? '' : tilde(client.configPath())}${client.notes ? `（${client.notes}）` : ''}`);
      console.log(client.kind === 'toml' ? client.entryText() : `  ${JSON.stringify(client.entry(), null, 2).split('\n').join('\n  ')}`);
    }
    console.log(`\n通用写法：command=${nodeExe}  args=[${serverJsSlash}]`);
  }
}

if (!doInstall && !doRemove) console.log('\n提示：--install 登记进所有已装的客户端（逐个自动备份）；--client zcode,cursor 只挑几家；--remove 移除。');
process.exit(bad);
