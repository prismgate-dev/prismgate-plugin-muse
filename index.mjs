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

async function readMuseUsage(settingsUrl, session) {
  const state = session();
  if (state.markSessionFailure) return state;
  function readPanel(doc) {
    for (const dialog of doc.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')) {
      if (!dialog.getClientRects().length || doc.defaultView.getComputedStyle(dialog).visibility === 'hidden') {
        continue;
      }
      const lines = (dialog.innerText || '').normalize('NFKC').split(/\r?\n/).map(line => line.trim());
      const start = lines.findIndex(line => /^(Usage|用量|使用量)$/i.test(line));
      if (start < 0) continue;
      const section = lines.slice(start + 1);
      const end = section.findIndex(line => /^(Language|语言|語言|Additional tokens|Extra tokens|额外|額外)/i.test(line));
      const usage = end < 0 ? section : section.slice(0, end);
      const tier = usage.find(line => /^[\p{L}\d +_-]{1,34}(?: plan|方案|计划|計劃)$/iu.test(line));
      const percent = usage.join(' ').match(/(?<![\d.-])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used\b|已使用|已用)|已(?:使)?用\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
      const used = Number(percent?.[1] ?? percent?.[2]);
      if (used >= 0 && used <= 100) return { tier, quotas: [{ label: '周额度百分比', total: 100, remaining: Number((100 - used).toFixed(6)) }] };
      if (tier) return { tier, quotas: [] };
    }
    return null;
  }

  const visible = readPanel(document);
  if (visible?.tier && visible.quotas.length) return visible;

  // 在同源 iframe 中打开 Muse 自带的设置入口，沿用当前账号会话。
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:fixed;left:-2000px;top:0;width:1280px;height:800px;border:0;pointer-events:none';
  frame.src = settingsUrl;
  let background = null;
  try {
    document.body.append(frame);
    const deadline = performance.now() + 2800;
    while (performance.now() < deadline) {
      if (frame.contentDocument?.URL?.startsWith('https://muse.ai/')) {
        const state = session(frame.contentDocument);
        if (state.markSessionFailure) return state;
      }
      if (frame.contentDocument?.URL === settingsUrl) {
        background = readPanel(frame.contentDocument) || background;
        if ((visible?.tier || background?.tier) && (visible?.quotas.length || background?.quotas.length)) break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    frame.remove();
  }

  const tier = visible?.tier || background?.tier;
  const quotas = visible?.quotas.length ? visible.quotas : background?.quotas || [];
  return tier || quotas.length ? { tier, quotas } : null;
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

export default ({ webProvider }) =>
  sessionProvider(webProvider, {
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
      const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
      if (panel && panel.getClientRects().length) {
        const firstLine = (panel.innerText || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        if (firstLine && firstLine.length <= 24) return '助手 · ' + firstLine;
      }
      return null;
    },
    async readAccountInfo(ctx, { profileId }) {
      if (!profileId || !ctx.webEval) return null;
      const script = '(' + readMuseUsage.toString() + ')(' + JSON.stringify(SETTINGS_URL) + ',' + museSession.toString() + ')';
      return checkedPage(await ctx.webEval(profileId, WEB_URL, script, { passive: true }).catch(() => null));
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
      const cfg = ctx.store?.read?.('plugin-config/muse') || {};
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
      const usage = await this.readAccountInfo(ctx, { profileId: pid });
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
