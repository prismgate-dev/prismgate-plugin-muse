import { sessionProvider, checkResponse, failSession } from './session.mjs';

/**
 * Muse 纯 Node + Electron 内置 Chromium 隔离页面原生插件（对照 czg86389-hub/muse2api 1:1 协议还原）。
 *
 * 完整支持：
 * - 通过 Electron 隔离窗口登录 https://muse.ai/（hatch_sess Cookie）；
 * - 页面内参考图附件注入 (DataTransfer -> input[type="file"])；
 * - 精准监控 [data-testid^="hatch-chat-attachment-presentation-"] 新生成的图/视频附件；
 * - 识别模型文本拒绝 (MuseModelRefusal)，避免把拒绝说明误判为媒体成功。
 */
const WEB_URL = 'https://muse.ai/';
const NEW_THREAD_URL = 'https://muse.ai/thread/new';
const SETTINGS_URL = 'https://muse.ai/?settings_tab=general';

// 只看路由和可见控件，不使用聊天正文判断账号状态。
function museSession(doc = document) {
  const path = new URL(doc.URL).pathname;
  const visible = selector => [...doc.querySelectorAll(selector)].some(el =>
    el.getClientRects().length && doc.defaultView.getComputedStyle(el).visibility !== 'hidden');
  if (/\/(?:captcha|challenge|verify|verification|checkpoint)(?:\/|$)/i.test(path) ||
      visible('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha/api2/bframe"], [data-testid="captcha"], input[autocomplete="one-time-code"]')) {
    return { markSessionFailure: 'verification' };
  }
  if (/\/(?:login|sign-?in)(?:\/|$)/i.test(path) ||
      visible('form input[autocomplete="current-password"], [data-testid="login-button"], form[action*="/login"]')) {
    return { markSessionFailure: 'expired' };
  }
  return { signedIn: visible('[data-testid="hatch-status-panel-sliding-surface"], [data-testid="account-email"], [data-testid="account-name"]') };
}

async function waitForMuseSession(session) {
  // 新打开的页面可能还没渲染账号控件。登录页和验证页立即返回。
  for (let i = 0; i < 10; i++) {
    const state = session();
    if (state.signedIn || state.markSessionFailure) return state;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return session();
}

function museRateLimit() {
  return { status: 429, retryable: true, cooldownScope: 'account', retryAfterMs: 300000,
    body: { code: 'RATE_LIMITED', retryable: true, error: 'Muse 当前账号频率或周额度受限，将自动切换其他可用账号' } };
}

function checkedPage(value) {
  if (value?.markSessionFailure === 'verification') failSession('verification', '请在 Muse 网页完成验证');
  if (value?.markSessionFailure === 'expired') failSession('expired', 'Muse 登录已失效，请重新登录');
  return value;
}

function count(value) {
  const m = String(value ?? '').trim().match(/^(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k|m|b|万|萬|亿|億)?$/i);
  if (!m) return;
  const unit = { k: 1e3, m: 1e6, b: 1e9, 万: 1e4, 萬: 1e4, 亿: 1e8, 億: 1e8 }[m[2]?.toLowerCase()] || 1;
  const n = Math.round(Number(m[1].replaceAll(',', '')) * unit);
  if (Number.isSafeInteger(n)) return n;
}

async function readMuseUsage(active, session, count) {
  const result = { quotas: [] };
  function reset(value) {
    if (!value) return;
    const raw = String(value).trim();
    const [, d, h, m] = raw.match(/^(?:(\d+)\s*(?:days?|d|天|日))?\s*(?:(\d+)\s*(?:hours?|hrs?|h|小时|小時))?\s*(?:(\d+)\s*(?:minutes?|mins?|m|分钟|分鐘))?/i);
    let time;
    if (d || h || m) time = Date.now() + ((d || 0) * 1440 + (h || 0) * 60 + Number(m || 0)) * 60000;
    else if (/^\d{10,13}$/.test(raw)) time = Number(raw) * (raw.length === 10 ? 1000 : 1);
    else {
      const md = raw.match(/^(\d{1,2})\s*(?:月|\/|-)\s*(\d{1,2})\s*日?(?:\s+(\d{1,2}):(\d{2}))?$/);
      if (md) {
        const now = new Date();
        const next = new Date(now.getFullYear(), Number(md[1]) - 1, Number(md[2]), Number(md[3] || 0), Number(md[4] || 0));
        if (+next < Date.now()) next.setFullYear(next.getFullYear() + 1);
        time = +next;
      } else {
        const date = raw.replace(/年|月/g, '/').replace(/日/g, '').replace(/\s+at\s+/i, ' ');
        time = Date.parse(date);
        if (Number.isFinite(time) && !/\b\d{4}\b/.test(date)) {
          const next = new Date(time);
          next.setFullYear(new Date().getFullYear());
          if (+next < Date.now()) next.setFullYear(next.getFullYear() + 1);
          time = +next;
        }
      }
    }
    if (Number.isSafeInteger(time) && time >= 1e12 && time < 1e13) return time;
  }
  function merge(tier, percent, balance, used, total, refresh) {
    if (typeof tier === 'string' && /^(?:(?:free|pro|plus|ultra|premium|basic|business|enterprise|team)(?: plan)?|(?:免费|免費|专业|專業|高级|高級|基础|基礎|旗舰|旗艦)(?:版)?(?:方案|计划|計劃)?)$/i.test(tier)) result.tier = tier;
    if (/^\d+(?:\.\d+)?$/.test(String(percent)) && Number(percent) <= 100) result.percent = Number(percent);
    const limit = count(total), spent = count(used);
    const left = count(balance) ?? (spent <= limit ? limit - spent : undefined);
    if (left != null) result.tokens = left;
    if (limit > 0 && left <= limit) result.total = limit;
    if (spent != null) result.spent = spent;
    result.refreshAt = reset(refresh) ?? result.refreshAt;
  }
  function json(root) {
    // 仅检查已知账号路径，不遍历聊天、附件或用户文本。
    for (const base of [root?.props?.pageProps, root?.data, root]) {
      for (const account of [base?.account, base?.currentUser, base?.viewer, base?.user, base]) {
        if (!account) continue;
        const usage = account.usage ?? account;
        const week = usage.weekly ?? usage.weeklyUsage ?? usage;
        const tokens = usage.tokens ?? account.tokens;
        const plan = account.subscription?.plan ?? account.plan ?? account.tier;
        merge(plan?.name ?? plan ?? account.subscription?.tier,
          week.usedPercent ?? week.percentUsed ?? week.weeklyUsedPercent ?? week.weekly_used_percent,
          tokens?.remaining ?? tokens?.balance ?? usage.tokenBalance ?? usage.additionalTokens ?? usage.remaining_tokens ?? tokens,
          tokens?.used ?? usage.tokensUsed, tokens?.total ?? usage.tokensTotal,
          week.resetAt ?? week.resetsAt ?? week.reset_at ?? week.refreshAt);
      }
    }
  }
  function parseLines(lines) {
    const start = lines.findIndex(x => /^(Usage|用量|使用量|使用情况|使用情況)$/i.test(x));
    if (start < 0) return false;
    const section = lines.slice(start + 1);
    const end = section.findIndex(x => /^(Language|语言|語言|Appearance|外观|外觀)$/i.test(x));
    const rows = end < 0 ? section : section.slice(0, end);
    const text = rows.join('\n');
    const pct = text.match(/(?<![\d.-])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used\b|已使用|已用)|已(?:使)?用\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
    const tokenText = text.match(/(?:(?:additional|extra|available|remaining)\s*tokens?|(?:额外的使用额度|額外的使用額度|额外额度|額外額度)|(?:额外|額外|可用|剩余|剩餘)\s*(?:tokens?|词元|詞元|代币|代幣|令牌)?)\s*:?\s*([^\n]*(?:\n[^\n]*)?)/i)?.[1] ?? '';
    const pair = tokenText.match(/^(?:(?:used|已使用|已用)\s*:?\s*)?([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)\s*(?:used|已用)?\s*\/\s*([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)(?!\s*%)/i);
    const spentOnly = tokenText.match(/^(?:used|已使用|已用)\s*:?\s*([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)(?!\s*%)/i);
    const single = tokenText.match(/^([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)(?!\s*%)\s*(used|已用|已使用)?/i);
    const remaining = text.match(/(?:剩余|剩餘)\s*([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)\s*(?:个|個)?\s*(?:词元|詞元|tokens?|代币|代幣|令牌)|([\d,.]+\s*(?:[kmb]|万|萬|亿|億)?)\s*(?:个|個)?\s*(?:tokens?|词元|詞元)\s*(?:left|remaining|available)/i);
    const remainingVal = remaining?.[1] ?? remaining?.[2];
    const when = text.match(/resets?\s+(?:in|on|at)\s+([^\n]+)|(?:将于|將於|还有|還有)\s*([^\n]+?)\s*(?:后|後)?重置|(?:周限额|週限額)?重置(?:时间|時間)?\s*:?\s*([^\n]+)/i);
    merge(rows.find(x => /^(?:(?:free|pro|plus|ultra|premium|basic|business|enterprise|team)(?: plan)?|(?:免费|免費|专业|專業|高级|高級|基础|基礎|旗舰|旗艦)(?:版)?(?:方案|计划|計劃)?)$/i.test(x)),
      pct?.[1] ?? pct?.[2],
      remainingVal ?? (pair || single?.[2] ? undefined : single?.[1]),
      pair?.[1] ?? spentOnly?.[1] ?? (single?.[2] ? single[1] : undefined), pair?.[2], when?.[1] ?? when?.[2] ?? when?.[3]);
    return true;
  }
  function panel() {
    let matched = false;
    for (const el of document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')) {
      if (!el.getClientRects().length || document.defaultView.getComputedStyle(el).visibility === 'hidden') continue;
      const lines = (el.innerText || '').normalize('NFKC').split(/\r?\n/).map(x => x.trim());
      if (parseLines(lines)) matched = true;
    }
    if (!matched && (active || /[?&]settings_tab=/.test(document.URL)) && document.body?.innerText) {
      const lines = (document.body.innerText || '').normalize('NFKC').split(/\r?\n/).map(x => x.trim());
      if (lines.some(x => /^(Language|语言|語言|Meta 账户|Meta Account)$/i.test(x))) parseLines(lines);
    }
  }
  const initial = session();
  if (initial.markSessionFailure) return initial;
  if (new URL(document.URL).origin !== 'https://muse.ai') return null;
  try {
    json(globalThis.__NEXT_DATA__);
    const injected = document.getElementById?.('__NEXT_DATA__')?.textContent;
    if (injected && injected.length < 1000000) json(JSON.parse(injected));
  } catch { /* 页面状态不可用时继续读取面板 */ }
  const complete = () => result.tier && result.percent != null && result.tokens != null && result.refreshAt;
  for (let i = 0; i <= (active ? 40 : 0); i++) {
    const state = session();
    if (state.markSessionFailure) return state;
    if (!complete()) panel();
    if (complete() || !active || i === 40) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const { tier, percent, tokens, total, refreshAt, spent, quotas } = result;
  if (!tier && percent == null && tokens == null && spent == null) return null;
  if (percent != null) quotas.push({ label: '周额度百分比', total: 100, remaining: Number((100 - percent).toFixed(2)), unit: '%' });
  if (tokens <= total) quotas.push({ label: 'Tokens', total, remaining: tokens });
  return { tier, quotas, tokens, refreshAt, spent };
}

function localUsage(ctx, profileId, refreshAt, kind, taskId) {
  const key = 'muse-usage/' + encodeURIComponent(profileId);
  try {
    const saved = ctx.store?.read?.(key);
    const stats = saved && (!saved.until || saved.until > Date.now()) ? { ...saved } : {};
    if (refreshAt > Date.now()) stats.until = refreshAt;
    if (kind && (!taskId || !stats.recent?.includes(taskId))) {
      stats[kind] = (stats[kind] || 0) + 1;
      stats.last = Date.now();
      if (taskId) stats.recent = [...(stats.recent || []).slice(-15), taskId];
    }
    if (kind || stats.until !== saved?.until) ctx.store?.save?.(key, stats);
    return stats;
  } catch { return {}; }
}

function compact(value) {
  const unit = value >= 1e8 ? 1e8 : value >= 1e4 ? 1e4 : 1;
  if (unit === 1) return value.toLocaleString('en-US');
  return Number((value / unit).toFixed(2)) + (unit === 1e8 ? ' 亿' : ' 万');
}

function summary(info, stats) {
  const week = info.quotas?.find(q => q.label === '周额度百分比');
  return [
    week && '周额度已用 ' + Number((100 - week.remaining).toFixed(2)) + '%',
    info.tokens != null && 'Tokens 剩余 ' + compact(info.tokens),
    info.spent != null && 'Tokens 已用 ' + compact(info.spent),
    '本地成功次数（对话 ' + (stats.chat || 0) + '、图片 ' + (stats.image || 0) + '、视频 ' + (stats.video || 0) + '）',
  ].filter(Boolean).join('；');
}

// 公共 Next.js 构建中的 fetchSubscriptionAction 标识。站点更换构建后允许回退到设置页。
const SUBSCRIPTION_ACTION = '40c985ea28ddf1a46e03882544f090568fddef8571';

async function subscriptionUsage(ctx, profileId) {
  const response = await ctx.webFetch(profileId, SETTINGS_URL, {
    method: 'POST', redirect: 'manual',
    headers: { Origin: 'https://muse.ai', Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8', 'Next-Action': SUBSCRIPTION_ACTION },
    body: JSON.stringify([{ includeAgreement: true }]),
  });
  checkResponse(response);
  if (!response.ok) return null;
  // Flight 数据按行分帧，其他帧可能不是 JSON。
  for (const line of (await response.text()).split('\n')) {
    if (!/^[\da-f]+:\{/.test(line)) continue;
    let frame;
    try { frame = JSON.parse(line.slice(line.indexOf(':') + 1)); } catch { continue; }
    const sub = frame?.subscription;
    if (frame?.success !== true || !sub) continue;
    const tier = sub.tier?.name?.replace(/^Muse\s+/i, '').trim();
    const percent = sub.usage?.percentUsed;
    const refreshAt = sub.usage?.resetsAt * 1000;
    // topupBalance 是内部计量单位，只有展示字段明确给出了词元数。
    const label = String(sub.topupRowValueLabel ?? '').normalize('NFKC');
    const m = label.match(/(?:剩余|剩餘|remaining)\s*([\d,.]+\s*[kmb万萬亿億]?)\s*(?:个|個)?\s*(?:词元|詞元|tokens?)|([\d,.]+\s*[kmb万萬亿億]?)\s*tokens?\s*(?:left|remaining|available)/i);
    const tokens = count(m?.[1] ?? m?.[2]);
    if (!tier || !Number.isFinite(percent) || percent < 0 || percent > 100 ||
        tokens == null || !Number.isSafeInteger(refreshAt) || refreshAt < 1e12 || refreshAt >= 1e13) return null;
    return { tier, tokens, refreshAt,
      quotas: [{ label: '周额度百分比', total: 100, remaining: Number((100 - percent).toFixed(2)), unit: '%' }] };
  }
  return null;
}

const IDENTITY_TTL_MS = 60000;
const identityReadings = new Map();

function assistantLabel(name) {
  const text = String(name ?? '').replace(/^助手\s*·\s*/, '').trim();
  if (!text || text.length > 24) return null;
  if (/[@<>\\\r\n\t]/.test(text) || /[A-Za-z0-9_-]{24,}/.test(text)) return null;
  if (!/^[\p{L}\p{N} .·•_-]{1,24}$/u.test(text)) return null;
  return '助手 · ' + text;
}

function normalizeIdentity(value) {
  if (typeof value === 'string') return assistantLabel(value);
  if (value && typeof value === 'object') return assistantLabel(value.name ?? value.identity?.name);
  return null;
}

// 在已打开页面读取助手昵称。不依赖面板可见性，兼容 aria-hidden / inert。
async function readMuseAssistantName(poll) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const valid = value => {
    const text = String(value ?? '').trim();
    return text && text.length <= 24 ? text : '';
  };
  const fromStore = () => {
    try {
      const state = globalThis.__hatch_store__?.getState?.();
      return valid(state?.identity?.name);
    } catch { return ''; }
  };
  const fromPanel = () => {
    const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
    if (!panel) return '';
    const firstLine = (panel.innerText || panel.textContent || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    return valid(firstLine);
  };
  const fromLocalStorage = () => {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) || '';
        if (!/^hatch-identity-cache(?:-v2)?:/.test(key)) continue;
        let parsed;
        try { parsed = JSON.parse(localStorage.getItem(key) || ''); } catch { continue; }
        const name = valid(parsed?.name ?? parsed?.identity?.name ?? parsed?.assistantName);
        if (name) return name;
      }
    } catch { /* 页面存储不可用时继续其他来源 */ }
    return '';
  };
  const identityName = row => {
    if (!row || typeof row !== 'object') return '';
    if (row.path === 'IDENTITY.md' || row.hasCustomName != null || row.identity?.name)
      return valid(row.identity?.name ?? row.name ?? row.value?.identity?.name ?? row.value?.name);
    return valid(row.identity?.name ?? row.value?.identity?.name);
  };
  const fromIndexedDB = async () => {
    if (!globalThis.indexedDB?.databases) return '';
    let timer;
    try {
      const names = await Promise.race([
        indexedDB.databases(),
        new Promise(resolve => { timer = setTimeout(() => resolve([]), 200); }),
      ]);
      for (const info of (names || []).slice(0, 6)) {
        if (!info?.name || !/hatch|identity|muse/i.test(info.name)) continue;
        const found = await Promise.race([
          new Promise(resolve => {
            let db;
            const done = value => { try { db?.close(); } catch {} resolve(valid(value)); };
            const open = indexedDB.open(info.name);
            open.onerror = () => done('');
            open.onblocked = () => done('');
            open.onsuccess = () => {
              db = open.result;
              const stores = [...(db.objectStoreNames || [])].slice(0, 8);
              if (!stores.length) return done('');
              let pending = stores.length;
              let hit = '';
              for (const storeName of stores) {
                try {
                  const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
                  req.onerror = () => { if (--pending === 0) done(hit); };
                  req.onsuccess = () => {
                    for (const row of req.result || []) {
                      const name = identityName(row);
                      if (name) hit = name;
                    }
                    if (--pending === 0) done(hit);
                  };
                } catch { if (--pending === 0) done(hit); }
              }
            };
          }),
          sleep(200).then(() => ''),
        ]);
        if (found) return found;
      }
    } catch { /* IndexedDB 不可用时忽略 */ }
    finally { clearTimeout(timer); }
    return '';
  };
  const readOnce = async () => fromStore() || fromLocalStorage() || fromPanel() || await fromIndexedDB();
  const rounds = poll ? 10 : 0;
  for (let i = 0; ; i++) {
    const name = await readOnce();
    if (name) return { name };
    if (i >= rounds) return null;
    await sleep(150);
  }
}

async function evalAssistantName(ctx, profileId, { passive = false, poll = false } = {}) {
  if (!profileId || !ctx.webEval) return null;
  const script = '(' + readMuseAssistantName.toString() + ')(' + Boolean(poll) + ')';
  try {
    return normalizeIdentity(await ctx.webEval(profileId, WEB_URL, script, passive ? { passive: true } : {}));
  } catch {
    return null;
  }
}

async function readAssistantIdentity(ctx, profileId) {
  const passive = await evalAssistantName(ctx, profileId, { passive: true, poll: true });
  if (passive) return passive;
  const task = pageQueue.then(() => evalAssistantName(ctx, profileId, { passive: false, poll: true }));
  pageQueue = task.then(() => {}, () => {});
  return task;
}

// 被动探测也可能创建隐藏页，两个阶段共用同一个进程内队列。
let pageQueue = Promise.resolve();
async function collect(ctx, profileId, passiveOnly = false) {
  if (!profileId) return null;
  if (!passiveOnly && ctx.webFetch) {
    try {
      const info = await subscriptionUsage(ctx, profileId);
      if (info) return info;
    } catch (error) {
      if (error?.markSessionFailure) throw error;
    }
  }
  const task = pageQueue.then(() => collectPage(ctx, profileId, passiveOnly));
  pageQueue = task.then(() => {}, () => {});
  return task;
}

async function collectPage(ctx, profileId, passiveOnly) {
  if (!profileId || !ctx.webEval) return null;
  const probe = async active => {
    const script = '(' + readMuseUsage.toString() + ')(' + active + ',' + museSession.toString() + ',' + count.toString() + ')';
    try {
      return checkedPage(await (active ? ctx.webEval(profileId, SETTINGS_URL, script, { reload: true })
        : ctx.webEval(profileId, WEB_URL, script, { passive: true })));
    } catch (error) {
      if (error?.markSessionFailure) throw error;
      return null;
    }
  };
  const quick = await probe(false);
  if (passiveOnly) return quick;
  const full = quick?.tier && quick.quotas?.some(q => q.label === '周额度百分比') && quick.tokens != null && quick.refreshAt;
  const page = full ? quick : await probe(true);
  const info = {};
  for (const key of ['tier', 'tokens', 'refreshAt', 'spent']) info[key] = page?.[key] ?? quick?.[key];
  info.quotas = [...new Map([...(quick?.quotas || []), ...(page?.quotas || [])].map(q => [q.label, q])).values()];
  if (!info.tier && !info.quotas.length && info.tokens == null && info.spent == null) return null;
  return info;
}

const MODELS = [
  { id: 'muse-spark', category: 'text' },
  { id: 'muse-image', category: 'image' },
  { id: 'muse-image-2.0', category: 'image' },
  { id: 'muse-video', category: 'video' },
  { id: 'muse-video-2.0', category: 'video' },
];

function buildMusePollVideoScript() {
  return `(async () => {
    const session = ${museSession.toString()};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isGenerating = () => Boolean(
      document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="停止"]')
    );
    const collectVideos = () => {
      const vids = [];
      const seen = new Set();
      for (const el of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"] video, div[class*="hatch-agent-bubble-bg"] video')) {
        if (el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]')) continue;
        const s = el.currentSrc || el.src || el.querySelector('source')?.src || '';
        if (s && !seen.has(s)) { seen.add(s); vids.push(s); }
      }
      return vids;
    };
    const tryOpenVideoViewer = async () => {
      const stale = new Set(
        [...document.querySelectorAll('[role="dialog"] video, [aria-modal="true"] video')]
          .map((v) => v.currentSrc || v.src || '')
          .filter(Boolean),
      );
      const candidates = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')]
        .filter((el) => !el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]'));
      const target = candidates[candidates.length - 1];
      if (!target) return '';
      (target.querySelector('button,[role="button"],img,video') || target).click();
      const viewDeadline = Date.now() + 12000;
      let foundSrc = '';
      while (Date.now() < viewDeadline) {
        await sleep(350);
        for (const v of document.querySelectorAll('video')) {
          const s = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (!s || stale.has(s) || !v.closest('[role="dialog"],[aria-modal="true"]')) continue;
          if (v.videoWidth > 0 && v.videoHeight > 0) { foundSrc = s; break; }
        }
        if (foundSrc) break;
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      return foundSrc;
    };
    const toDataUrlIfBlob = async (src) => {
      if (!src || !src.startsWith('blob:')) return src;
      try {
        const blob = await (await fetch(src)).blob();
        return await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : src);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
      } catch { return src; }
    };
    await sleep(600);
    const state = session();
    if (state.markSessionFailure) return state;
    let videos = collectVideos();
    const generating = isGenerating();
    if (!videos.length && !generating) {
      const v = await tryOpenVideoViewer();
      if (v) videos.push(v);
    }
    const outVideos = [];
    for (const src of videos) outVideos.push(await toDataUrlIfBlob(src));
    const bubbles = [...document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')].filter((b) => /hatch-agent-bubble-bg/.test(b.className || ''));
    const lastText = bubbles.length ? (bubbles[bubbles.length - 1].innerText || '').trim() : '';
    return { videos: outVideos, generating, lastText, url: location.href };
  })()`;
}

function buildMuseEvalScript(prompt, expectMedia, expectVideo = false, refDataUrls = []) {
  return `(async () => {
    const session = ${museSession.toString()};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
    const scrollBottom = () => {
      const els = [...document.querySelectorAll('*')].filter((e) => {
        const s = getComputedStyle(e);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 100;
      });
      els.sort((a, b) => b.scrollHeight - a.scrollHeight);
      if (els[0]) els[0].scrollTop = els[0].scrollHeight;
      const se = document.scrollingElement || document.body;
      if (se) se.scrollTop = se.scrollHeight;
    };
    const getChatScope = () =>
      document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
    const getAgentBubbles = () => {
      const scope = getChatScope();
      return [...scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')]
        .filter((b) => /hatch-agent-bubble-bg/.test(b.className || ''));
    };
    const isGenerating = () => Boolean(
      document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="停止"]')
    );
    const collectMedia = () => {
      const imgs = [];
      const vids = [];
      const seen = new Set();
      const addEl = (el, tid) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (el.closest('form, [class*="chat-user-bubble"], [class*="group/msg"], [data-testid*="presentation-file"]')) return;
        const v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
        const img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
        const isVid = (tid || '').includes('video') || Boolean(v);
        if (v) {
          const vSrc = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (vSrc && !seen.has('v:' + vSrc)) {
            seen.add('v:' + vSrc);
            vids.push(vSrc);
          }
        }
        if (img && !isVid) {
          const iSrc = img.currentSrc || img.src || '';
          if (iSrc && !iSrc.includes('avatar') && !iSrc.includes('emoji') && !seen.has('i:' + iSrc)) {
            seen.add('i:' + iSrc);
            imgs.push(iSrc);
          }
        }
      };
      for (const a of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')) {
        addEl(a, a.getAttribute('data-testid') || '');
      }
      for (const m of document.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video')) {
        const s = m.currentSrc || m.src || '';
        if (s && !s.includes('avatar') && !s.includes('emoji')) addEl(m.parentElement || m, 'agent-media');
      }
      return { images: imgs, videos: vids };
    };
    const toDataUrlIfBlob = async (src) => {
      if (!src || !src.startsWith('blob:')) return src;
      try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        return await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : src);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
      } catch {
        return src;
      }
    };
    const findInput = () => {
      const h = document.querySelector('[data-hatch-shell-hydration-state]');
      if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return null;
      const tas = [...document.querySelectorAll('textarea')].filter((t) => visible(t) && !t.disabled);
      const preferred = tas.find((t) => !t.closest('[role="dialog"]')) || tas[0];
      if (preferred) return preferred;
      return [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')].find(visible) || null;
    };
    const findSendButton = (ta) => {
      if (!ta) return null;
      const labelRe = /^(?:send(?:\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
      const testIdRe = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
      const isSend = (b) => {
        if (!visible(b) || b.closest(
          'aside,nav,[role="navigation"],div[class*="chat-user-bubble"],div[class*="group/msg"],div[class*="hatch-chat-groupable-bubble"]'
        )) return false;
        return (
          labelRe.test((b.getAttribute('aria-label') || '').trim()) ||
          testIdRe.test((b.getAttribute('data-testid') || '').trim()) ||
          labelRe.test((b.innerText || '').trim())
        );
      };
      for (let r = ta.parentElement; r && r !== document.body; r = r.parentElement) {
        const b = [...r.querySelectorAll('button,[role="button"]')].find(isSend);
        if (b) return b;
        if (r.matches('form,main,[role="main"]')) break;
      }
      const form = ta.closest('form');
      if (form) {
        const sub = form.querySelector('button[type="submit"]');
        if (sub && visible(sub)) return sub;
      }
      return null;
    };
    const isBtnDisabled = (b) =>
      Boolean(b.disabled || b.matches(':disabled') || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]'));

    // 仅在发送前识别网页明确展示的账号限制，避免重复提交已受理任务。
    const limitNotice = () => [...document.querySelectorAll('[role="alert"], [role="status"]')]
      .filter(visible).map(el => el.innerText || '').find(text => /(?:weekly|week).{0,35}(?:limit|quota|exhausted)|(?:rate limit|too many requests)|周.{0,12}(?:额度|限额).{0,12}(?:用尽|达到|不足)|频率.{0,10}(?:限制|过高)/i.test(text));
    let input = null;
    for (let i = 0; i < 30; i++) {
      const state = session();
      if (state.markSessionFailure) return state;
      if (limitNotice()) return { rateLimited: true };
      input = findInput();
      if (input) break;
      await sleep(500);
    }
    if (!input) throw new Error('Muse 页面未就绪或未登录，请重新打开网页确认登录状态');

    const refs = ${JSON.stringify(refDataUrls)};
    if (refs.length) {
      const fileInput = document.querySelector('input[type="file"]');
      if (fileInput) {
        const dt = new DataTransfer();
        for (let idx = 0; idx < refs.length; idx++) {
          const resp = await fetch(refs[idx]);
          const blob = await resp.blob();
          dt.items.add(new File([blob], 'ref-' + idx + '.png', { type: blob.type || 'image/png' }));
        }
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(800);
      }
    }

    scrollBottom();
    const baseMedia = collectMedia();
    const beforeImages = new Set(baseMedia.images);
    const beforeVideos = new Set(baseMedia.videos);
    const baseBubbles = getAgentBubbles();
    const baseCount = baseBubbles.length;
    const baseLastEl = baseBubbles[baseBubbles.length - 1] || null;
    const baseLastText = baseLastEl ? (baseLastEl.innerText || '').trim() : '';

    input.scrollIntoView({ block: 'center', inline: 'nearest' });
    input.focus();
    if (input.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, ${JSON.stringify(prompt)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      input.textContent = ${JSON.stringify(prompt)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    let clicked = false;
    const sendDeadline = Date.now() + 3500;
    while (Date.now() < sendDeadline) {
      const btn = findSendButton(input);
      if (btn && !isBtnDisabled(btn)) {
        btn.click();
        clicked = true;
        break;
      }
      await sleep(100);
    }
    if (!clicked) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }

    const readNewTurnText = () => {
      const bs = getAgentBubbles();
      let turn = [];
      if (baseLastEl) {
        const idx = bs.indexOf(baseLastEl);
        if (idx >= 0) {
          turn = bs.slice(idx + 1);
        } else if (bs.length > baseCount) {
          turn = bs.slice(baseCount);
        } else if (bs.length > 0 && !document.contains(baseLastEl)) {
          const last = bs[bs.length - 1];
          const t = (last.innerText || '').trim();
          if (t && t !== baseLastText) turn = [last];
        }
      } else {
        turn = bs;
      }
      return turn.map((b) => (b.innerText || '').trim()).filter(Boolean).join('\\n');
    };

    const expectMediaFlag = ${JSON.stringify(expectMedia)};
    const expectVideoFlag = ${JSON.stringify(expectVideo)};
    const startedAt = Date.now();
    // 视频任务在提交并确认送达后（最多等待 25s 拿线程 URL）即转为异步 processing，交由 GET /v1/videos/:id 轮询，彻底避免单次 RPC 超时。
    const deadline = startedAt + (expectVideoFlag ? 25000 : expectMediaFlag ? 110000 : 90000);
    const images = [];
    const videos = [];
    let text = '';
    let stableTicks = 0;
    const interval = expectMediaFlag ? 600 : 300;

    // 移植自重构前 gateways/muse2api/engine.py (_open_video_viewer)：
    // 聊天区视频附件有时仅渲染封面图，需点击打开 [role=dialog]/[aria-modal=true] 查看器提取真正的 <video> src。
    const tryOpenVideoViewer = async () => {
      const stale = new Set(
        [...document.querySelectorAll('[role="dialog"] video, [aria-modal="true"] video')]
          .map((v) => v.currentSrc || v.src || '')
          .filter(Boolean),
      );
      const candidates = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')]
        .filter((el) => !el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]'));
      const target = candidates[candidates.length - 1];
      if (!target) return '';
      const clickable = target.querySelector('button,[role="button"],img,video') || target;
      clickable.click();
      const viewDeadline = Date.now() + 18000;
      let foundSrc = '';
      while (Date.now() < viewDeadline) {
        await sleep(400);
        let best = null;
        for (const v of document.querySelectorAll('video')) {
          const s = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (!s || stale.has(s)) continue;
          if (!v.closest('[role="dialog"],[aria-modal="true"]')) continue;
          if (!(v.videoWidth > 0) || !(v.videoHeight > 0)) continue;
          const area = v.videoWidth * v.videoHeight;
          if (!best || area > best.area) best = { src: s, area };
        }
        if (best?.src) {
          foundSrc = best.src;
          break;
        }
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      return foundSrc;
    };

    while (Date.now() < deadline) {
      await sleep(interval);
      const state = session();
      if (state.markSessionFailure) return state;
      scrollBottom();
      if (expectMediaFlag) {
        const curMedia = collectMedia();
        for (const src of curMedia.images) {
          if (!beforeImages.has(src) && !images.includes(src)) images.push(src);
        }
        for (const src of curMedia.videos) {
          if (!beforeVideos.has(src) && !videos.includes(src)) videos.push(src);
        }
        if (expectVideoFlag ? videos.length > 0 : (images.length > 0 || videos.length > 0)) break;
      }
      const curText = readNewTurnText();
      const hasStop = isGenerating();
      if (curText) {
        if (curText === text) {
          stableTicks++;
          if (!expectMediaFlag) {
            if (!hasStop && stableTicks >= 4) break;
            if (hasStop && stableTicks >= 150) break;
          } else if (!hasStop && stableTicks >= 15 && Date.now() - startedAt > 8000) {
            if (expectVideoFlag && !videos.length) {
              const viewerSrc = await tryOpenVideoViewer();
              if (viewerSrc && !videos.includes(viewerSrc)) videos.push(viewerSrc);
            }
            break;
          }
        } else {
          text = curText;
          stableTicks = 0;
        }
      } else if (Date.now() - startedAt > 25000) {
        const tail = (document.body?.innerText || '').slice(-400);
        if (/Still sending|Delivery not confirmed|仍在发送中|正在发送|未确认送达/i.test(tail)) {
          return { deliveryFailed: true, text: '', images: [], videos: [] };
        }
      }
    }

    if (expectVideoFlag && !videos.length) {
      const viewerSrc = await tryOpenVideoViewer();
      if (viewerSrc && !videos.includes(viewerSrc)) videos.push(viewerSrc);
    }

    const outImages = [];
    for (const src of images) outImages.push(await toDataUrlIfBlob(src));
    const outVideos = [];
    for (const src of videos) outVideos.push(await toDataUrlIfBlob(src));
    const currentUrl = location.href;
    const isThreadUrl = new RegExp('^https://muse\\\\.ai/thread/(?!new(?:$|[/?#]))[^/?#]+', 'i').test(currentUrl);
    return {
      text,
      images: outImages,
      videos: outVideos,
      pending: expectVideoFlag && !outVideos.length && (isGenerating() || isThreadUrl),
      threadUrl: isThreadUrl ? currentUrl : '',
    };
  })()`;
}

export default ({ webProvider }) => {
  // SDK 在 5 秒时截止查询，且仅保留整数额度和固定说明。
  // 列表可等待同一次查询完成，补回小数额度和本地统计。
  const readings = new Map();
  const provider = sessionProvider(webProvider, {
    id: 'muse',
    webUrl: WEB_URL,
    pageIdentity: function pageIdentity(origin, mask, reveal) {
      if (location.origin !== origin) return null;
      // 仅接受个人资料或设置中的当前账号，忽略聊天对象及助手的 identity。
      const fields = [...document.querySelectorAll(
        '[role="dialog"] input[autocomplete="email"], [role="dialog"] input[type="email"][readonly], [data-testid="account-email"]'
      )].filter(e => e.getClientRects().length);
      const emails = [...new Set(fields.map(e => (e.value || e.innerText || '').trim()).filter(mask))];
      if (emails.length === 1) return reveal ? emails[0] : mask(emails[0]);
      const names = [...document.querySelectorAll('[data-testid="account-name"], [role="dialog"] input[autocomplete="nickname"]')]
        .filter(e => e.getClientRects().length);
      if (names.length === 1 && !reveal) {
        const name = (names[0].value || names[0].innerText || '').trim();
        if (name.length >= 2) return name.slice(0, 1) + '•••' + (name.length > 3 ? name.slice(-1) : '');
      }
      if (reveal) return null;
      // 未打开设置弹窗时读取 Muse 当前 AI 助手昵称，明确标注“助手 · ”避免与用户邮箱混淆。
      try {
        const stored = globalThis.__hatch_store__?.getState?.()?.identity?.name;
        if (stored && String(stored).trim() && String(stored).trim().length <= 24) return '助手 · ' + String(stored).trim();
      } catch { /* store 尚未就绪时继续读面板 */ }
      const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
      if (panel) {
        const firstLine = (panel.innerText || panel.textContent || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        if (firstLine && firstLine.length <= 24) return '助手 · ' + firstLine;
      }
      return null;
    },
    async externalIdentity(ctx, { profileId, refresh, reveal } = {}) {
      if (!profileId || reveal) return null;
      const now = Date.now();
      for (const [id, entry] of identityReadings) {
        if (!entry.pending && entry.until <= now) identityReadings.delete(id);
      }
      let reading = identityReadings.get(profileId);
      if (!refresh && reading?.value && reading.until > now) return reading.value;
      if (reading?.pending) return reading.pending;
      const pending = readAssistantIdentity(ctx, profileId).then(value => {
        if (identityReadings.get(profileId)?.pending === pending) {
          if (value) identityReadings.set(profileId, { value, until: Date.now() + IDENTITY_TTL_MS });
          else identityReadings.delete(profileId);
        }
        return value;
      }).catch(() => {
        if (identityReadings.get(profileId)?.pending === pending) identityReadings.delete(profileId);
        return null;
      });
      identityReadings.set(profileId, { pending, until: Infinity });
      return pending;
    },
    async readAccountInfo(ctx, { profileId }) {
      const now = Date.now();
      for (const [id, entry] of readings) {
        if (entry.expires !== Infinity && now - entry.started > 600000) readings.delete(id);
      }
      let reading = readings.get(profileId);
      if (!reading || reading.expires <= now) {
        reading = { started: now, expires: Infinity, result: collect(ctx, profileId) };
        readings.set(profileId, reading);
      }
      try {
        const info = await reading.result;
        if (!info) {
          if (readings.get(profileId) === reading) readings.delete(profileId);
          return null;
        }
        if (reading.expires === Infinity) {
          reading.expires = Math.min(Date.now() + 60000, info.refreshAt || Infinity);
        }
        return { ...info, identityMissingHint: '未识别当前 Muse 助手',
          note: summary(info, localUsage(ctx, profileId, info.refreshAt)) };
      } catch (error) {
        if (readings.get(profileId) === reading) readings.delete(profileId);
        throw error;
      }
    },
    cookieDomains: ['muse.ai', '.muse.ai'],
    requiredCookies: ['hatch_sess'],
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Muse 网页账号',
        session: { cookies },
      };
    },
    async discoverModels(ctx, account) {
      if (!account?.profileId || !ctx.webFetch) return [];
      const resp = await ctx.webFetch(account.profileId, WEB_URL, { redirect: 'manual' });
      checkResponse(resp);
      if (!resp.ok) throw Error('Muse 网页返回 HTTP ' + resp.status);
      const html = resp.text?.() || '';
      if (/<title[^>]*>\s*(?:Just a moment|Security check|Verify you are human|安全验证)/i.test(html)) {
        failSession('verification', '请在 Muse 网页完成验证');
      }
      if (/<title[^>]*>\s*(?:Log in|Sign in|登录)(?:\s|<)|<form\b[^>]*action=["'][^"']*\/login/i.test(html)) {
        failSession('expired', 'Muse 登录已失效，请重新登录');
      }
      const probe = async (script, options) => {
        try {
          return checkedPage(await ctx.webEval(account.profileId, WEB_URL, script, options));
        } catch (error) {
          if (error?.markSessionFailure) throw error;
          return null;
        }
      };
      let state;
      if (ctx.webEval) {
        state = await probe('(' + museSession.toString() + ')()', { passive: true });
        if (!state?.signedIn) {
          state = await probe('(' + waitForMuseSession.toString() + ')(' + museSession.toString() + ')');
        }
      }
      return MODELS.map((m) => ({ ...m, source: state?.signedIn ? 'live' : 'capability' }));
    },
    async execute(ctx, { kind, model, body, account, profileId, task, remote }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 Muse 网页会话，请先点击「网页登录」');
      const cfg = ctx.config?.get?.() ?? ctx.store?.read?.('plugin-config/muse') ?? {};
      const timeoutMs = (cfg.pollTimeoutSec ?? 240) * 1000;
      if (task && remote && /^https:\/\/muse\.ai\/thread\/[^/?#]+/i.test(String(remote))) {
        const threadUrl = new URL(remote);
        const startedAt = Number(threadUrl.hash.match(/^#pg-started=(\d+)$/)?.[1]) || Date.now();
        threadUrl.hash = '';
        const pollId = `${threadUrl}#pg-started=${startedAt}`;
        const remaining = timeoutMs - (Date.now() - startedAt);
        const timeout = {
          status: 200,
          state: 'failed',
          remote: pollId,
          body: { status: 'failed', error: 'Muse 视频生成等待超时' },
        };
        if (remaining <= 0) return timeout;
        let timer;
        let reply;
        try {
          reply = await Promise.race([
            ctx.webEval(pid, String(threadUrl), buildMusePollVideoScript()),
            new Promise(resolve => { timer = setTimeout(() => resolve(timeout), remaining); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (reply === timeout || Date.now() - startedAt >= timeoutMs) return timeout;
        const pollRes = checkedPage(reply);
        const videos = Array.isArray(pollRes?.videos) ? pollRes.videos : [];
        if (videos.length) {
          localUsage(ctx, pid, null, 'video', String(startedAt));
          return {
            status: 200,
            state: 'succeeded',
            remote: String(remote),
            body: { status: 'succeeded', images: [], videos },
          };
        }
        if (pollRes?.generating) {
          return {
            status: 200,
            state: 'processing',
            remote: pollId,
            body: { status: 'processing', images: [], videos: [] },
          };
        }
        const detail = pollRes?.lastText ? `（Muse 回复：${String(pollRes.lastText).slice(0, 120)}）` : '';
        return {
          status: 200,
          state: 'failed',
          remote: String(remote),
          body: { status: 'failed', error: 'Muse 视频生成未返回媒体' + detail },
        };
      }
      const usage = await collect(ctx, pid, true);
      if (usage?.quotas?.some(q => q.label === '周额度百分比' && q.remaining === 0)) return museRateLimit();
      const prompt = String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供提示词' } };
      const expectVideo = kind === 'video' || model.includes('video');
      const expectMedia = ['generate', 'image', 'video'].includes(kind) || model.includes('image') || expectVideo;
      const refs = Array.isArray(body?.images)
        ? body.images.filter((u) => typeof u === 'string' && /^data:image\//i.test(u)).slice(0, 10)
        : [];
      const evalScript = buildMuseEvalScript(prompt, expectMedia, expectVideo, refs);
      const startedAt = Date.now();
      let res = checkedPage(await ctx.webEval(pid, NEW_THREAD_URL, evalScript, { reload: true }));
      if (res?.rateLimited || res?.status === 429) return museRateLimit();
      if (res?.deliveryFailed) {
        res = checkedPage(await ctx.webEval(pid, NEW_THREAD_URL, evalScript, { reload: true }));
      }
      if (res?.rateLimited || res?.status === 429) return museRateLimit();
      if (res?.deliveryFailed) {
        return { status: 502, body: { error: 'Muse 消息未成功送达后端（仍在发送中），请检查网络或代理后重试' } };
      }
      if (expectMedia) {
        const mediaList = expectVideo ? res.videos : res.images;
        if (expectVideo && !mediaList?.length && res?.pending && res?.threadUrl) {
          return {
            status: 200,
            state: 'processing',
            remote: `${res.threadUrl.split('#')[0]}#pg-started=${startedAt}`,
            body: { status: 'processing', images: [], videos: [] },
          };
        }
        if (!mediaList?.length) {
          const detail = res.text ? `（Muse 回复：${String(res.text).slice(0, 120)}）` : '';
          return { status: 502, body: { error: 'Muse 未返回所请求的媒体' + detail } };
        }
        localUsage(ctx, pid, null, expectVideo ? 'video' : 'image');
        return {
          status: 200,
          state: 'succeeded',
          body: {
            status: 'succeeded',
            images: res.images || [],
            videos: res.videos || [],
            data: (res.images || []).map((url) => ({ url })),
          },
        };
      }
      if (!res.text?.trim()) return { status: 502, body: { error: 'Muse 未返回文本' } };
      localUsage(ctx, pid, null, 'chat');
      if (body?.stream) {
        const chunkPayload = JSON.stringify({
          id: 'chatcmpl-muse-' + Date.now(),
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: res.text || '' }, finish_reason: 'stop' }],
        });
        return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
      }
      return {
        status: 200,
        body: {
          id: 'chatcmpl-muse-' + Date.now(),
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: res.text || '' }, finish_reason: 'stop' }],
        },
      };
    },
  });

  const sync = provider.syncWebAccount;
  if (sync) provider.syncWebAccount = async function(ctx, args = {}) {
    if (args.interactive) {
      readings.delete(args.profileId);
      identityReadings.delete(args.profileId);
    }
    return sync.call(this, ctx, { ...args, refreshInfo: true });
  };
  const accounts = provider.accounts;
  if (accounts) provider.accounts = async function(ctx, op, args = {}) {
    const rows = await accounts.call(this, ctx, op, args);
    if (op === 'removeAccount' || (op === 'sync' && args.failure)) {
      readings.delete(args.profileId);
      identityReadings.delete(args.profileId);
    }
    if (op !== 'accounts' || !args.includeBenefits) return rows;
    await Promise.all(rows.map(async row => {
      const reading = readings.get(row.profileId);
      if (!reading || !row.accountInfo || row.enabled === false || args.pausedAccountIds?.includes(row.id) ||
          reading.started > row.accountInfo.checkedAt || Date.now() - reading.started > 600000) return;
      const info = await reading.result.catch(() => null);
      if (!info || readings.get(row.profileId) !== reading) return;
      const stats = localUsage(ctx, row.profileId);
      row.accountInfo = { ...row.accountInfo, tier: info.tier ?? null, quotas: info.quotas,
        tokens: info.tokens, refreshAt: info.refreshAt, identityMissingHint: '未识别当前 Muse 助手',
        note: summary(info, stats) };
    }));
    return rows;
  };
  return provider;
};
