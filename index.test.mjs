import test from 'node:test';
import assert from 'node:assert/strict';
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
