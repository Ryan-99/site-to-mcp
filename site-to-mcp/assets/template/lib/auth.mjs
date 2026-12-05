// 登录：会话存盘 → 探活 → 失效就重新登录（账号密码接口优先，其次浏览器代登录；都不行留一条手动登录窗口的路）
import fs from 'node:fs';
import { ACCOUNT_FILE, AUTH_DIR, SESSION_FILE, SITE } from './config.mjs';
import { launch, newSiteContext } from './browser.mjs';
import {
  ApiError,
  AuthRequiredError,
  addCookies,
  dumpCookies,
  dumpStorage,
  envelopeState,
  fetchPage,
  hasSession,
  loadCookies,
  loadStorage,
  parseJson,
  setReloginHook,
  setStorage,
} from './http.mjs';

// ---------- 会话存盘 ----------
function saveSession(meta = {}) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify({ cookies: dumpCookies(), storage: dumpStorage(), ...meta, savedAt: new Date().toISOString() }, null, 2));
}

export function loadSession() {
  try {
    const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    loadCookies(s.cookies);
    loadStorage(s.storage);
    return s;
  } catch {
    loadCookies([]);
    loadStorage(null);
    return null;
  }
}

/** 把内存里的凭据写回会话文件（保留账号信息）；浏览器代登录之外拿到的登录态靠它落盘 */
export function persistSession(meta = {}) {
  saveSession(meta);
}

// ---------- 账号密码（账号密码接口登录的站点才用）----------
/** 账号密码：优先环境变量 SITE_LOGIN_USER / SITE_LOGIN_PASS，其次登录时保存的 auth/account.json；都没有返回 null */
export function credentials() {
  const { SITE_LOGIN_USER: user, SITE_LOGIN_PASS: pass } = process.env;
  if (user && pass) return { user, pass };
  try {
    const a = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8'));
    if (a.user && a.pass) return { user: a.user, pass: a.pass };
  } catch {}
  return null;
}
export const hasCredentials = () => !!credentials();

/** 保存账号密码：由人自己在终端输入一次（node cli.mjs login），只落在登录凭据文件夹里 */
export function saveAccount({ user, pass }) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(ACCOUNT_FILE, JSON.stringify({ user, pass }, null, 2), { mode: 0o600 });
}

/** 清掉保存的账号（密码不对时调用，下次登录重新输入） */
export function forgetAccount() {
  fs.rmSync(ACCOUNT_FILE, { force: true });
}

/** 忘掉本机保存的登录态和账号 */
export function logout() {
  loadCookies([]);
  loadStorage(null);
  for (const f of [SESSION_FILE, ACCOUNT_FILE]) fs.rmSync(f, { force: true });
}

// ---------- 探活 ----------
const tryJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 发探活请求，按结果判断登录态；没登录返回 null */
export async function whoami() {
  if (SITE.noLogin) return { loggedIn: true };
  const { path, method = 'GET', params, form, json, loggedIn } = SITE.probe;
  const r = await fetchPage(path, { method, params, form, json, maxRedirects: 5 });
  const text = await r.text();
  const parsed = tryJson(text);
  // 站点自己写的判定优先
  if (loggedIn) return loggedIn({ status: r.status, url: r.url, text, json: parsed }) ? { loggedIn: true } : null;
  if (parsed && envelopeState(parsed) === 'auth') return null;
  return { loggedIn: true };
}

const probe = async () => {
  try {
    return await whoami();
  } catch (e) {
    if (e instanceof AuthRequiredError) return null;
    throw e;
  }
};

let inflight = null;
// 自动登录失败后的冷却：避免每个工具调用都重新等一遍登录
let cooldownUntil = 0;
let lastLoginError = null;

/**
 * 确保可用会话：载入存盘的会话 → 探活；失效则重新登录。
 * 返回 {loggedIn:true}；登不上时返回 {loggedIn:false, reason}（原因是一句给人看的话）。
 */
export async function ensureSession() {
  if (!hasSession()) loadSession();
  let me = await probe();
  if (!me) {
    // 内存里的凭据可能旧了：重读磁盘会话（别的进程可能刚刷新过）再试一次
    loadSession();
    me = await probe();
  }
  if (me) return me;
  if (manualInflight) return { loggedIn: false, reason: `登录窗口已打开，等你完成登录后再试（可用 ${SITE.prefix}_login_status 查看）` };
  try {
    return { ...(await login()), autoRelogin: true };
  } catch (e) {
    if (e instanceof ApiError || e instanceof AuthRequiredError) return { loggedIn: false, reason: e.message };
    throw e;
  }
}

/**
 * 登录。工具各自开工前的自动登录走冷却（刚失败过就不再重试，免得每次都白等一遍）；
 * 人或 Agent 明确要求登录时传 fresh: true，跳过冷却。
 */
export async function login({ fresh = false } = {}) {
  if (SITE.noLogin) throw new ApiError(`这个站不用登录：出现 401 或 403，多半是那个页面要更高权限，或者地址不对`);
  if (inflight) return inflight;
  inflight = (async () => {
    if (!fresh && Date.now() < cooldownUntil && lastLoginError) throw new ApiError(lastLoginError);
    try {
      const me = await loginOnce();
      persistSession(); // 浏览器代登录自己存过盘；账号密码接口这条路要在这里存
      cooldownUntil = 0;
      lastLoginError = null;
      return me;
    } catch (e) {
      if (e instanceof ApiError) {
        cooldownUntil = Date.now() + 60_000;
        lastLoginError = e.message;
      }
      throw e;
    }
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

async function loginOnce() {
  const c = credentials();
  if (SITE.passwordLogin) {
    // 用账号密码登录、前面又没有门户的站：没保存账号就别去开浏览器干等 30 秒了，直接告诉人该做什么
    if (!c && !SITE.portal) throw new ApiError(`这个站用账号密码登录，但还没有保存账号：运行  node cli.mjs login  输入一次；或调用 ${SITE.prefix}_login(mode="manual") 弹窗自己登`);
    if (c) {
      await passwordLogin(c);
      const me = await probe();
      if (me) return me;
    }
  }
  return browserLogin({ manual: false });
}

// 账号密码登录接口：账号密码来自 credentials()（环境变量或登录时保存的文件），不写进代码
async function passwordLogin({ user, pass }) {
  const pl = SITE.passwordLogin;
  const fill = v => (v === 'USER' ? user : v === 'PASS' ? pass : v);
  const payload = JSON.parse(JSON.stringify(pl.json ?? pl.form ?? {}, (_, v) => fill(v)));
  const r = await fetchPage(pl.path, { method: pl.method ?? 'POST', json: pl.json ? payload : undefined, form: pl.form ? payload : undefined, raw: true });
  const j = parseJson(await r.text(), r.status);
  if (pl.ok ? !pl.ok(j) : envelopeState(j) === 'error') throw new ApiError(`账号密码登录没有通过：${j?.message ?? j?.msg ?? JSON.stringify(j).slice(0, 120)}`);
}

const firstLine = e => String(e?.message ?? e).split('\n')[0].slice(0, 120);

// ---------- 浏览器代登录 ----------
// 独立浏览器打开站点首页：站点自己弹出的登录流程（统一身份门户、单点登录、已在本机登录的客户端）会自动走完；
// 人必须亲自登录的站点，manual 模式弹出窗口让他自己登。怎么算登录成功，以探活请求为准，所以这里不替任何站点猜页面。
async function browserLogin({ manual, verbose = false } = {}) {
  const t0 = Date.now();
  const say = s => verbose && console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
  const browser = await launch({ headless: !manual });
  const blocked = [];
  try {
    // 从干净的状态开始：接口这边的旧凭据清掉，登录成没成只看浏览器里走出来的结果
    loadCookies([]);
    loadStorage(null);
    const context = await newSiteContext(browser);
    const page = await context.newPage();
    if (manual) await page.setViewportSize({ width: 1100, height: 780 }).catch(() => {});
    page.on('console', m => {
      const t = m.text();
      if (/Permission was denied|blocked by CORS policy/i.test(t)) blocked.push(t.replace(/\s+/g, ' ').slice(0, 200));
    });
    const open = () => page.goto(SITE.base + SITE.home, { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
      // 电脑上的代理软件偶尔抖一下会让第一次打不开，隔两秒再试一次
      await open().catch(async e => {
        if (!/net::ERR_/.test(String(e?.message ?? ''))) throw e;
        say(`第一次没打开（${firstLine(e)}），两秒后再试`);
        await page.waitForTimeout(2000);
        return open();
      });
    } catch (e) {
      throw new ApiError(`浏览器打不开${SITE.name}（${firstLine(e)}）。电脑上开着代理软件的话，确认它在正常运行，或把 ${new URL(SITE.base).hostname} 加进直连名单后重试`);
    }
    say(`已打开 ${SITE.base + SITE.home}`);
    const deadline = Date.now() + (manual ? 5 * 60_000 : 30_000);
    let seen = null;
    let last = null;
    while (Date.now() < deadline) {
      // 浏览器里的凭据一有变化就同步给接口并用探活确认；人还没操作时凭据不变，不会反复打扰站点
      const cookies = await context.cookies().catch(() => []);
      const fingerprint = cookies.map(c => `${c.domain}${c.name}=${c.value}`).join('\n');
      if (fingerprint !== seen) {
        seen = fingerprint;
        addCookies(cookies);
        const items = await readStorage(page);
        if (items) setStorage(items);
        const ok = await probe().catch(() => false);
        last = await describe(page);
        say(`浏览器停在 ${last.land || '（没有页面）'}｜《${last.title}》｜凭据 ${cookies.length} 条 → 探活${ok ? '通过' : '没过'}${last.text ? `｜${last.text.slice(0, 100)}` : ''}`);
        if (ok) {
          // 以浏览器里的凭据为准（它才是走完登录流程的那个），存盘给接口用
          loadCookies(await context.cookies().catch(() => []));
          const me = { loggedIn: true };
          saveSession(me);
          return me;
        }
      }
      await page.waitForTimeout(1000);
    }
    const where = last?.land ? `浏览器停在「${last.land}」${last.text ? `（${last.text.slice(0, 80)}）` : ''}` : '浏览器没有打开页面';
    const hint = blocked.length
      ? '浏览器拦下了页面对本机程序的请求：站点前面若有统一身份门户，要在站点设定的 portal 里填它的来源。'
      : '';
    throw new ApiError(
      manual
        ? `手动登录没有完成（等待超时）。可以重新调用 ${SITE.prefix}_login(mode="manual")`
        : `${SITE.name}的自动登录没有通过：${where}。${hint}需要人亲自登录时，调用 ${SITE.prefix}_login(mode="manual") 弹出窗口自己登一次`
    );
  } finally {
    await browser.close().catch(() => {});
  }
}

const describe = page =>
  page
    .evaluate(() => ({
      land: location.host + location.pathname + location.hash.slice(0, 60),
      title: document.title,
      text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
    }))
    .catch(() => ({ land: '', title: '', text: '' }));

const readStorage = page =>
  SITE.storageAuth
    ? page
        .evaluate(() => {
          try {
            return { ...localStorage };
          } catch {
            return null;
          }
        })
        .catch(() => null)
    : null;

/** 登录走不通时看原因：把浏览器每一步停在哪、凭据几条、探活过没过，逐步打印出来 */
export async function diagnose() {
  return browserLogin({ manual: false, verbose: true });
}

// ---------- 手动登录（后台进行）----------
// 工具调用有时限（常见 30 秒），等不了人慢慢登，所以窗口一开就返回，结果用登录状态工具查
let manualInflight = null;
let manualResult = null;

export function startManualLogin() {
  if (manualInflight) return { status: 'pending' };
  manualResult = null;
  manualInflight = (async () => {
    try {
      manualResult = { status: 'ok', at: Date.now(), me: await browserLogin({ manual: true }) };
    } catch (e) {
      manualResult = { status: 'failed', at: Date.now(), error: e.message };
    } finally {
      manualInflight = null;
    }
  })();
  return { status: 'pending' };
}

export function manualLoginStatus() {
  if (manualInflight) return { status: 'pending' };
  return manualResult ? { ...manualResult } : { status: 'none' };
}

// 只读请求遇到登录失效时自动重登（供 http 模块调用）；登不上时把原因原样抛给调用方
setReloginHook(() => login());
