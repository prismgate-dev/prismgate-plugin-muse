import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin from './index.mjs';

let spec;
test.beforeEach(() => { spec = plugin({ webProvider: options => options }); });

const account = { id: 'mock', profileId: 'test' };
const response = (status, text = '') => ({ ok: status === 200, status, text: () => text });
const fetchSequence = (...results) => ({ webFetch: async () => results.shift() });

test('区分失效、人工验证和普通网络错误', async () => {
  for (const [res, failure] of [
    [response(401), 'expired'], [response(403), 'verification'],
    [{ status: 302, headers: { location: '/login' } }, 'expired'],
    [response(200, '<title>Just a moment...</title>'), 'verification'],
    [response(503), undefined],
  ]) {
    await assert.rejects(spec.discoverModels(fetchSequence(res), account), e => e.markSessionFailure === failure);
  }
});

test('发送与视频轮询遇到验证时立即停止，不重发', async () => {
  for (const task of [false, true]) {
    let requests = 0;
    const ctx = { webEval: async () => {
      requests++;
      return { markSessionFailure: 'verification', deliveryFailed: true };
    } };
    const result = await spec.execute(ctx, { task, remote: 'https://muse.ai/thread/mock',
      model: 'muse-video', account, body: { prompt: 'test' } });
    assert.equal(result.markSessionFailure, 'verification');
    assert.equal(requests, 1);
  }
});

test('聊天正文不影响账号判断，保留正常视频轮询', async () => {
  const ctx = { ...fetchSequence(response(200, 'login captcha 风控')), webEval: async () => ({ signedIn: true }) };
  assert.equal((await spec.discoverModels(ctx, account)).length, 5);
  ctx.webEval = async () => ({ generating: true });
  const result = await spec.execute(ctx, { account, task: true, remote: 'https://muse.ai/thread/mock' });
  assert.equal(result.state, 'processing');
});

test('已登录时直接返回 live，页面尚未就绪时仅主动复查一次', async () => {
  for (const initial of [null, { signedIn: false }, { signedIn: true }]) {
    const calls = [];
    const ctx = { ...fetchSequence(response(200)), webEval: async (_, url, script, options) => {
      calls.push(!!options?.passive);
      return options?.passive ? initial : { signedIn: true };
    } };
    const models = await spec.discoverModels(ctx, account);
    assert.deepEqual(calls, initial?.signedIn ? [true] : [true, false]);
    assert.equal(models.length, 5);
    assert.ok(models.every(m => m.source === 'live'));
  }
});

test('残留 Cookie 不能覆盖失效、验证或未确认的会话', async () => {
  const stale = { ...account, session: { cookies: [{ name: 'hatch_sess', value: 'old' }] } };
  for (const failure of ['expired', 'verification']) {
    for (const passive of [true, false]) {
      let calls = 0;
      const ctx = { ...fetchSequence(response(200)), webEval: async () =>
        ++calls === (passive ? 1 : 2) ? { markSessionFailure: failure } : null };
      await assert.rejects(spec.discoverModels(ctx, stale), e => e.markSessionFailure === failure);
      assert.equal(calls, passive ? 1 : 2);
    }
  }
  const ctx = { ...fetchSequence(response(200)), webEval: async () => ({ signedIn: false }) };
  const models = await spec.discoverModels(ctx, stale);
  assert.ok(models.every(m => m.source === 'capability'));
});
test('发送前限流返回账号冷却，已提交轮询和内容拒绝不换号', async () => {
  const args = { kind: 'image', model: 'muse-image', account, body: { prompt: 'test' } };
  for (const value of [{ rateLimited: true }, { status: 429 }]) {
    const result = await spec.execute({ webEval: async (_, __, ___, options) => options?.passive ? null : value }, args);
    assert.deepEqual(result, { status: 429, retryable: true, cooldownScope: 'account', retryAfterMs: 300000, body: { code: 'RATE_LIMITED', retryable: true, error: 'Muse 当前账号频率或周额度受限，将自动切换其他可用账号' } });
  }
  const rejected = await spec.execute({ webEval: async (_, __, ___, options) => options?.passive ? null : ({ text: '内容不允许', images: [] }) }, args);
  assert.equal(rejected.retryable, undefined);
  const poll = await spec.execute({ webEval: async () => ({ status: 429 }) }, { ...args, task: true, remote: 'https://muse.ai/thread/test' });
  assert.equal(poll.retryable, undefined);
});

test('清单声明的默认配置与执行行为一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('./prism-plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(manifest.configSchema.map(field => [field.key, field.default])), { pollTimeoutSec: 240 });
});

test('视频轮询跨调用累计时间，实时读取自定义超时', async t => {
  const startedAt = 1000;
  const clock = t.mock.method(Date, 'now', () => startedAt);
  const threadUrl = 'https://muse.ai/thread/mock';
  let settings;
  let polls = 0;
  const ctx = {
    store: { read: key => { assert.equal(key, 'plugin-config/muse'); return settings; } },
    webEval: async (_pid, url, _script, opts) => {
      if (opts?.passive) return {};
      if (opts?.reload) return { pending: true, threadUrl };
      assert.equal(url, threadUrl);
      polls++;
      return { generating: true };
    },
  };
  const submitted = await spec.execute(ctx, { account, model: 'muse-video', body: { prompt: 'test' } });
  assert.equal(submitted.state, 'processing');
  const poll = () => spec.execute(ctx, { account, task: true, remote: submitted.remote });
  clock.mock.mockImplementation(() => startedAt + 239_000);
  assert.equal((await poll()).state, 'processing');
  clock.mock.mockImplementation(() => startedAt + 240_000);
  assert.equal((await poll()).state, 'failed');
  settings = { pollTimeoutSec: 600 };
  assert.equal((await poll()).state, 'processing');
  settings = { pollTimeoutSec: 60 };
  assert.match((await poll()).body.error, /超时/);
  assert.equal(polls, 2);
});

import { runInNewContext } from 'node:vm';

function fixture(text, { path = '/', json, delay = 0 } = {}) {
  const calls = [];
  let ticks = 0;
  const document = {
    URL: 'https://muse.ai' + path,
    defaultView: { getComputedStyle: () => ({ visibility: 'visible' }) },
    querySelectorAll: selector => selector.startsWith('[role=') && ticks >= delay && text
      ? [{ innerText: text, getClientRects: () => [1] }] : [],
  };
  return { calls, ticks: () => ticks, async webEval(pid, url, script, opts) {
    calls.push([pid, url, opts]);
    if (opts?.passive && !json) return null;
    return runInNewContext(script, { document, URL, Date, __NEXT_DATA__: json,
      setTimeout(fn, ms) { assert.equal(ms, 200); ticks++; fn(); } });
  } };
}

test('关闭登录页后直开设置，等待延迟渲染并读取周额度、余额和相对时间', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ctx = fixture('Usage\nPro plan\n32.5% used\nResets in 3d 4h\nAdditional tokens: 1,500\nLanguage\nprivate@example.org', { delay: 25 });
  const info = await spec.readAccountInfo(ctx, account);
  assert.deepEqual(ctx.calls, [['test', 'https://muse.ai/', { passive: true }],
    ['test', 'https://muse.ai/?settings_tab=general', { reload: true }]]);
  assert.equal(ctx.ticks(), 25);
  assert.equal(info.tier, 'Pro plan');
  assert.equal(info.tokens, 1500);
  assert.equal(info.refreshAt, now + 76 * 3600000);
  assert.equal(JSON.stringify(info.quotas), JSON.stringify([{ label: '周额度百分比', total: 100, remaining: 67.5, unit: '%' }]));
  assert.equal(info.identityMissingHint, '未识别当前 Muse 助手');
  assert.doesNotMatch(info.note, /private/);
});

test('中文面板、绝对时间、K/M 和已用与总量', async () => {
  const info = await spec.readAccountInfo(fixture('用量\n专业版方案\n已使用 40%\n额外 tokens 2.5K\n将于 2030年5月6日 10:00 重置'), account);
  assert.equal(info.tier, '专业版方案');
  assert.equal(info.tokens, 2500);
  assert.equal(info.quotas[0].remaining, 60);
  assert.equal(info.quotas[0].unit, '%');
  assert.equal(info.refreshAt, new Date(2030, 4, 6, 10).getTime());
  const pair = await spec.readAccountInfo(fixture('Usage\nFree plan\n100% used\nExtra tokens\n1.5K / 2M\nResets on May 6, 2030'), { profileId: 'pair' });
  assert.equal(pair.tokens, 1998500);
  assert.equal(pair.quotas[1].total, 2000000);
  assert.equal(pair.quotas[1].remaining, pair.tokens);
  assert.match(pair.note, /已用 1,500/);
  assert.equal(pair.refreshAt, Date.parse('May 6, 2030'));
});

test('注入状态完整时只被动读取一次，零余额有效', async () => {
  const ctx = fixture(null, { json: { props: { pageProps: { account: { plan: 'Plus plan',
    usage: { weekly: { usedPercent: 25, resetAt: 1900000000 }, tokens: { used: 200, total: 200 } } } } } } });
  const info = await spec.readAccountInfo(ctx, account);
  assert.equal(ctx.calls.length, 1);
  assert.equal(info.tokens, 0);
  assert.equal(info.refreshAt, 1900000000000);
  assert.equal(info.quotas[0].remaining, 75);
});

test('设置页登录失效和验证精准抛错，空面板最多等待八秒', async () => {
  for (const [path, reason] of [['/login', 'expired'], ['/challenge', 'verification']]) {
    await assert.rejects(spec.readAccountInfo(fixture(null, { path }), account), e => e.markSessionFailure === reason);
  }
  const empty = fixture('Chat\nPro plan\n100% used');
  assert.equal(await spec.readAccountInfo(empty, account), null);
  assert.equal(empty.ticks(), 40);
});

test('成功计数按账号隔离，视频重复轮询去重，到期清零', async t => {
  const values = new Map();
  const store = { read: k => values.get(k), save: (k, v) => values.set(k, v) };
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const ctx = { store, webEval: async (_, url, script, opts) => opts?.passive
    ? { tier: 'Pro plan', quotas: [{ label: '周额度百分比', remaining: 60, total: 100 }], tokens: 50, refreshAt: Date.now() + 1000 }
    : { text: 'ok', images: ['image'], videos: ['video'] } };
  await spec.readAccountInfo(ctx, account);
  for (const model of ['muse-spark', 'muse-image']) await spec.execute(ctx, { model, account, body: { prompt: 'private' } });
  for (let i = 0; i < 2; i++) await spec.execute(ctx, { account, task: true, model: 'muse-video', remote: 'https://muse.ai/thread/a#pg-started=' + now });
  assert.match((await spec.readAccountInfo(ctx, account)).note, /对话 1、图片 1、视频 1/);
  assert.match((await spec.readAccountInfo(ctx, { profileId: 'other' })).note, /对话 0/);
  clock.mock.mockImplementation(() => now + 2000);
  assert.match((await spec.readAccountInfo(ctx, account)).note, /对话 0、图片 0、视频 0/);
});

test('保活触发刷新，账号列表恢复 SDK 过滤的小数和动态说明', async () => {
  const provider = plugin({ webProvider: options => ({
    async syncWebAccount(ctx, args) {
      assert.equal(args.refreshInfo, true);
      await options.readAccountInfo(ctx, args);
    },
    async accounts() {
      return [{ ...account, accountInfo: { checkedAt: Date.now(), quotas: [], note: '默认说明' } }];
    },
  }) });
  const ctx = fixture('Usage\nUltra plan\n32.5% used\nAdditional tokens: 1,500\nResets in 1d');
  await provider.syncWebAccount(ctx, account);
  const [row] = await provider.accounts(ctx, 'accounts', { includeBenefits: true });
  assert.equal(row.accountInfo.quotas[0].remaining, 67.5);
  assert.equal(row.accountInfo.quotas[0].unit, '%');
  assert.equal(row.accountInfo.identityMissingHint, '未识别当前 Muse 助手');
  assert.match(row.accountInfo.note, /本地成功次数/);
  assert.equal(ctx.calls.length, 2);
});

test('已用 Tokens 不作为余额，普通页面异常不触发换号', async () => {
  const info = await spec.readAccountInfo(fixture('用量\n免费方案\n已用 10%\n额外 tokens 已使用 1.5K'), account);
  assert.equal(info.tokens, undefined);
  assert.match(info.note, /Tokens 已用 1,500/);
  assert.equal(await spec.readAccountInfo({ webEval: async () => { throw Error('network'); } }, { profileId: 'offline' }), null);
});

test('精准解析中文设置弹窗（使用情况 / 免费版 / 1月4日 / 剩余 10 亿个词元）', async () => {
  const dialogText = [
    '设置',
    '通用',
    'Meta 账户',
    '使用情况',
    '免费版',
    '已使用 0%',
    '周限额重置时间: 1月4日',
    '额外的使用额度',
    '已使用 0%（剩余 10 亿个词元）',
    '从不过期',
    '升级',
    '语言',
    '外观',
  ].join('\n');
  const info = await spec.readAccountInfo(fixture(dialogText), account);
  assert.equal(info.tier, '免费版');
  assert.equal(info.tokens, 1_000_000_000);
  assert.equal(info.quotas[0].label, '周额度百分比');
  assert.equal(info.quotas[0].remaining, 100);
  assert.ok(Number.isSafeInteger(info.refreshAt));
  const d = new Date(info.refreshAt);
  assert.equal(d.getMonth() + 1, 1);
  assert.equal(d.getDate(), 4);
  assert.match(info.note, /周额度已用 0%/);
  assert.match(info.note, /Tokens 剩余 10 亿/);
});

function flight(label = '已使用 0%（剩余 10\u00a0亿个词元）') {
  return response(200, '0:{"a":"$@1"}\n1:' + JSON.stringify({ success: true, subscription: {
    tier: { name: 'Muse 免费版' }, usage: { percentUsed: 83, resetsAt: 1900000000 },
    topupBalance: 40000000, topupRowValueLabel: label,
  } }));
}

test('订阅直连不打开页面，按词元展示字段读取余额', async () => {
  let pages = 0;
  const info = await spec.readAccountInfo({ webEval() { pages++; }, webFetch(pid, url, init) {
    assert.equal(pid, account.profileId);
    assert.equal(url, 'https://muse.ai/?settings_tab=general');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Origin, 'https://muse.ai');
    assert.ok(init.headers['Next-Action']);
    return flight();
  } }, account);
  assert.equal(pages, 0);
  assert.equal(info.tier, '免费版');
  assert.equal(info.tokens, 1e9);
  assert.equal(info.quotas[0].remaining, 17);
  assert.equal(info.quotas[0].unit, '%');
  assert.equal(info.refreshAt, 1900000000000);
  assert.match(info.note, /Tokens 剩余 10 亿/);
});

test('接口不可用或数据不全时降级，失败结果不缓存', async () => {
  const ctx = fixture('Usage\nFree plan\n20% used\nAdditional tokens: 500\nResets in 1d');
  for (const res of [response(404), response(200, '1:{'), flight('unknown'), null]) {
    ctx.webFetch = () => { if (!res) throw Error('offline'); return res; };
    const info = await spec.readAccountInfo(ctx, { profileId: String(ctx.calls.length) });
    assert.equal(info.tokens, 500);
    assert.deepEqual(ctx.calls.at(-1)[2], { reload: true });
  }
  assert.equal(await spec.readAccountInfo(fetchSequence(response(404)), account), null);
  assert.equal((await spec.readAccountInfo(fetchSequence(flight()), account)).tokens, 1e9);
});

test('登录失效和验证直接抛错，之后可重试', async () => {
  let pages = 0;
  for (const [res, reason] of [[response(401), 'expired'], [response(403), 'verification'],
    [{ status: 302, headers: { location: '/login' } }, 'expired']]) {
    await assert.rejects(spec.readAccountInfo({ ...fetchSequence(res), webEval() { pages++; } }, account),
      e => e.markSessionFailure === reason);
  }
  assert.equal(pages, 0);
});

test('多个账号的被动和主动页面采集串行，抛错释放队列', async () => {
  let active = 0, peak = 0;
  const ctx = { async webEval(pid, url, script, opts) {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (pid === 'bad') return { markSessionFailure: 'expired' };
    return opts.passive ? null : { tokens: Number(pid) };
  } };
  const results = await Promise.allSettled(['bad', '1', '2'].map(profileId => spec.readAccountInfo(ctx, { profileId })));
  assert.equal(peak, 1);
  assert.equal(results[0].reason.markSessionFailure, 'expired');
  assert.deepEqual(results.slice(1).map(x => x.value.tokens), [1, 2]);
});

test('同一账号并发合并，60 秒后重读，账号之间独立', async t => {
  let now = 1800000000000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const ctx = { webFetch() { calls++; return flight('25K tokens remaining'); } };
  const read = () => spec.readAccountInfo(ctx, account);
  await Promise.all([read(), read(), read()]);
  now += 59999;
  assert.match((await read()).note, /Tokens 剩余 2.5 万/);
  assert.equal(calls, 1);
  await spec.readAccountInfo(ctx, { profileId: 'other' });
  assert.equal(calls, 2);
  now++;
  await read();
  assert.equal(calls, 3);
});

test('已用和剩余分别紧凑显示，数值保持原精度', async () => {
  const info = await spec.readAccountInfo({ webEval: () => ({ tokens: 1500, spent: 25000 }) }, account);
  assert.match(info.note, /Tokens 剩余 1,500；Tokens 已用 2.5 万/);
  assert.equal(info.spent, 25000);
});

function identityPage({ delay = 0, name = '星尘' } = {}) {
  let ticks = 0;
  return {
    ticks: () => ticks,
    async webEval(_pid, url, script) {
      assert.equal(url, 'https://muse.ai/');
      const page = {
        document: {
          querySelector: selector => ticks >= delay && String(selector).includes('hatch-status-panel-sliding-surface')
            ? { innerText: name, textContent: name, getClientRects: () => [] } : null,
        },
        localStorage: { length: 0, key: () => null, getItem: () => null },
        indexedDB: null,
        Date,
        setTimeout(fn, ms) { assert.equal(ms, 150); ticks++; fn(); },
        __hatch_store__: { getState: () => ({ identity: { name: ticks >= delay ? name : '' } }) },
      };
      page.globalThis = page;
      return runInNewContext(script, page);
    },
  };
}

test('昵称异步短轮询命中隐藏面板和页面 store', async () => {
  const ctx = identityPage({ delay: 2, name: '星尘' });
  assert.equal(await spec.externalIdentity(ctx, { profileId: 'poll-hit', refresh: true }), '助手 · 星尘');
  assert.ok(ctx.ticks() >= 2);
});

test('同一账号 60 秒内复用昵称缓存，刷新后重读', async t => {
  let now = 1800000000000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const ctx = { webEval: async () => { calls++; return { name: '北辰' }; } };
  const read = (refresh = false) => spec.externalIdentity(ctx, { profileId: 'cache-id', refresh });
  assert.equal(await read(), '助手 · 北辰');
  now += 59999;
  assert.equal(await read(), '助手 · 北辰');
  assert.equal(calls, 1);
  now++;
  assert.equal(await read(), '助手 · 北辰');
  assert.equal(calls, 2);
  assert.equal(await read(true), '助手 · 北辰');
  assert.equal(calls, 3);
});

test('多账号昵称按 profileId 隔离且并发合并', async () => {
  const seen = [];
  const ctx = { webEval: async pid => {
    seen.push(pid);
    await new Promise(resolve => setImmediate(resolve));
    return { name: pid === 'acct-a' ? '甲助' : '乙助' };
  } };
  const [a1, a2, b] = await Promise.all([
    spec.externalIdentity(ctx, { profileId: 'acct-a', refresh: true }),
    spec.externalIdentity(ctx, { profileId: 'acct-a', refresh: true }),
    spec.externalIdentity(ctx, { profileId: 'acct-b', refresh: true }),
  ]);
  assert.equal(a1, '助手 · 甲助');
  assert.equal(a2, '助手 · 甲助');
  assert.equal(b, '助手 · 乙助');
  assert.equal(seen.filter(id => id === 'acct-a').length, 1);
  assert.equal(seen.filter(id => id === 'acct-b').length, 1);
});

test('昵称读取失败时返回 null 且不抛错', async () => {
  assert.equal(await spec.externalIdentity({ webEval: async () => { throw Error('offline'); } }, { profileId: 'id-fail' }), null);
  assert.equal(await spec.externalIdentity({ webEval: async () => null }, { profileId: 'id-empty' }), null);
  assert.equal(await spec.externalIdentity({}, { profileId: 'id-missing' }), null);
  assert.equal(await spec.externalIdentity({ webEval: async () => ({ name: '星尘' }) }, { profileId: 'id-reveal', reveal: true }), null);
});

test('视频超时优先读取 ctx.config.get', async t => {
  const startedAt = 1000;
  const clock = t.mock.method(Date, 'now', () => startedAt);
  const threadUrl = 'https://muse.ai/thread/mock';
  const ctx = {
    config: { get: () => ({ pollTimeoutSec: 60 }) },
    store: { read: () => ({ pollTimeoutSec: 600 }) },
    webEval: async (_pid, url, _script, opts) => {
      if (opts?.passive) return {};
      if (opts?.reload) return { pending: true, threadUrl };
      assert.equal(url, threadUrl);
      return { generating: true };
    },
  };
  const submitted = await spec.execute(ctx, { account, model: 'muse-video', body: { prompt: 'test' } });
  clock.mock.mockImplementation(() => startedAt + 60_000);
  assert.equal((await spec.execute(ctx, { account, task: true, remote: submitted.remote })).state, 'failed');
});
