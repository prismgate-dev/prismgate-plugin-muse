import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin from './index.mjs';

const spec = plugin({ webProvider: options => options });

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
