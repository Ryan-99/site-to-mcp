// 本机加密：登录凭据（账号密码、会话）落盘前加密，只有这台电脑上的这个系统用户解得开。
//   Windows：系统自带的 DPAPI（经 PowerShell 调用，不用装任何东西）
//   macOS：钥匙串（security 命令）
//   Linux：libsecret（secret-tool 命令；没装就退回明文）
// 都用不了时退回明文（文件权限只给本人），自检会提示。环境变量 MCP_SECRET_STORE=plain 强制明文（排查问题时用）。
// 存下来的是一串「方案:内容」：dpapi:<密文>、keychain:<条目名>、secret-tool:<条目名>、plain:<base64>
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const forcePlain = () => String(process.env.MCP_SECRET_STORE || '').toLowerCase() === 'plain';
const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const unb64 = s => Buffer.from(String(s), 'base64').toString('utf8');

// ---------- 各平台的做法 ----------
const PS = op =>
  `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim(); ` +
  `$o=[Security.Cryptography.ProtectedData]::${op}([Convert]::FromBase64String($i),$null,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($o))`;
const PS_ARGS = op => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS(op)];

const firstLine = r => String(r.stderr || r.error?.message || '没有输出').trim().split('\n')[0].slice(0, 160);
function runSync(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (r.status !== 0) throw new Error(`${cmd}：${firstLine(r)}`);
  return String(r.stdout ?? '').trim();
}
function runAsync(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), 20000);
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.on('error', reject);
    p.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${cmd}：${err.trim().split('\n')[0].slice(0, 160) || `退出码 ${code}`}`));
    });
    p.stdin.end(input ?? '');
  });
}

const scheme = () => (forcePlain() ? 'plain' : process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? 'keychain' : 'secret-tool');
// 钥匙串条目名只用安全字符：服务名 + 账号名（账号名里带程序目录的指纹，同一台电脑装两份互不干扰）
const entryOf = id => {
  const [svc, acct] = String(id).split('|');
  return { svc: svc.replace(/[^\w.-]/g, '_'), acct: acct.replace(/[^\w.:-]/g, '_') };
};
export const entryName = (service, name, home) => `${service}|${name}:${crypto.createHash('sha1').update(String(home)).digest('hex').slice(0, 10)}`;

function sealWith(s, text, id) {
  if (s === 'dpapi') return `dpapi:${runSync('powershell.exe', PS_ARGS('Protect'), b64(text))}`;
  const { svc, acct } = entryOf(id);
  if (s === 'keychain') {
    // 经 security -i 从标准输入传，内容不出现在进程参数里；内容先转成 base64，免去引号转义
    runSync('security', ['-i'], `add-generic-password -U -a "${acct}" -s "${svc}" -w "${b64(text)}"\n`);
    return `keychain:${svc}|${acct}`;
  }
  if (s === 'secret-tool') {
    runSync('secret-tool', ['store', `--label=${svc} ${acct}`, 'service', svc, 'account', acct], b64(text));
    return `secret-tool:${svc}|${acct}`;
  }
  return `plain:${b64(text)}`;
}
async function sealWithAsync(s, text, id) {
  if (s === 'dpapi') return `dpapi:${await runAsync('powershell.exe', PS_ARGS('Protect'), b64(text))}`;
  return sealWith(s, text, id); // 钥匙串和 secret-tool 本身很快，同步做就行
}

const cache = new Map(); // 密文 → 明文：同一份密文不重复解（每次解要起一个进程）
let fallbackReason = '';

/** 加密一段文字（同步）。id 是钥匙串条目名（entryName 生成）；加密不了时退回明文并记下原因 */
export function seal(text, id) {
  const s = scheme();
  try {
    const out = sealWith(s, text, id);
    cache.set(out, String(text));
    return out;
  } catch (e) {
    fallbackReason = `${s} 用不了（${e.message}），凭据以明文保存`;
    return `plain:${b64(text)}`;
  }
}

/** 加密（异步，不卡住正在处理的请求）：会话滚动刷新时落盘用 */
export async function sealAsync(text, id) {
  const s = scheme();
  try {
    const out = await sealWithAsync(s, text, id);
    cache.set(out, String(text));
    return out;
  } catch (e) {
    fallbackReason = `${s} 用不了（${e.message}），凭据以明文保存`;
    return `plain:${b64(text)}`;
  }
}

/** 解密。不认识的格式原样返回（兼容旧版本的明文文件）；解不开时抛错 */
export function unseal(stored) {
  const v = String(stored ?? '');
  if (cache.has(v)) return cache.get(v);
  const i = v.indexOf(':');
  const kind = i > 0 ? v.slice(0, i) : '';
  const body = v.slice(i + 1);
  let out;
  if (kind === 'plain') out = unb64(body);
  else if (kind === 'dpapi') out = unb64(runSync('powershell.exe', PS_ARGS('Unprotect'), body));
  else if (kind === 'keychain') {
    const { svc, acct } = entryOf(body);
    out = unb64(runSync('security', ['find-generic-password', '-a', acct, '-s', svc, '-w']));
  } else if (kind === 'secret-tool') {
    const { svc, acct } = entryOf(body);
    out = unb64(runSync('secret-tool', ['lookup', 'service', svc, 'account', acct]));
  } else return v;
  cache.set(v, out);
  return out;
}

/** 删掉钥匙串里的条目（退出登录时）；文件里的密文随文件一起删，不用管 */
export function forget(stored) {
  const v = String(stored ?? '');
  cache.delete(v);
  const [kind, body] = [v.slice(0, v.indexOf(':')), v.slice(v.indexOf(':') + 1)];
  try {
    if (kind === 'keychain') {
      const { svc, acct } = entryOf(body);
      spawnSync('security', ['delete-generic-password', '-a', acct, '-s', svc], { windowsHide: true });
    } else if (kind === 'secret-tool') {
      const { svc, acct } = entryOf(body);
      spawnSync('secret-tool', ['clear', 'service', svc, 'account', acct], { windowsHide: true });
    }
  } catch {}
}

/** 自检用：这台电脑上凭据用什么方式保存、能不能来回加解密 */
export function secretStatus(id) {
  const s = scheme();
  if (s === 'plain') return { scheme: 'plain', ok: false, note: '按环境变量 MCP_SECRET_STORE=plain 以明文保存' };
  try {
    const probe = `selfcheck-${Date.now()}`;
    const sealed = sealWith(s, probe, id);
    const back = unseal(sealed);
    forget(sealed);
    if (back !== probe) throw new Error('解出来的内容对不上');
    return { scheme: s, ok: true, note: { dpapi: 'Windows 系统加密（DPAPI），只有当前用户解得开', keychain: 'macOS 钥匙串', 'secret-tool': 'Linux 密钥环（libsecret）' }[s] };
  } catch (e) {
    return { scheme: s, ok: false, note: `${s} 用不了（${e.message}），凭据会以明文保存（文件权限只给本人）` };
  }
}

export const lastFallback = () => fallbackReason;
