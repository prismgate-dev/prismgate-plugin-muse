// 发现和权益查询的异常由 SDK 兜底。先同步同一会话的状态，避免旧请求熔断新登录。
export function sessionProvider(webProvider, spec) {
  const checked = (read) => async (ctx, account = {}, ...args) => {
    const { profileId } = account;
    const accountId = account.id ||
      (await provider.accounts?.(ctx, 'accounts'))?.find(a => a.profileId === profileId)?.id;
    function revision() {
      if (!accountId || !profileId) return;
      try {
        const endpoint = provider.endpoint(ctx, { accountId });
        if (endpoint.profileId === profileId) return endpoint.revision;
      } catch { /* 已停用、删除或重新登录 */ }
    }
    const before = revision();
    try {
      return await read.call(spec, ctx, account, ...args);
    } catch (error) {
      const failure = error?.markSessionFailure;
      if (failure && before && before === revision()) {
        await provider.accounts(ctx, 'sync', { profileId, failure });
      }
      throw error;
    }
  };
  const provider = webProvider({
    ...spec,
    readAccountInfo: checked(spec.readAccountInfo),
    discoverModels: checked(spec.discoverModels),
    async execute(ctx, request) {
      try {
        return await spec.execute(ctx, request);
      } catch (error) {
        if (!error?.markSessionFailure) throw error;
        return { status: error.status, markSessionFailure: error.markSessionFailure, body: { error: error.message } };
      }
    },
  });
  return provider;
}

export function failSession(failure, message) {
  const status = failure === 'expired' ? 401 : 403;
  throw Object.assign(new Error(message), { status, markSessionFailure: failure });
}

export function checkResponse(response) {
  const { status, headers } = response;
  const target = headers?.location || headers?.Location || response.url || '';
  const path = String(target).split(/[?#]/, 1)[0];
  if (status === 403 || /\/(?:challenge|captcha|checkpoint|verify|verification|sorry)(?:\/|$)/i.test(path)) {
    failSession('verification', '账号访问受限，请打开网页完成验证');
  }
  if (status === 401 || /^https:\/\/accounts\.google\.com\//i.test(path) ||
      /\/(?:login|sign-?in|ServiceLogin)(?:\/|$)/i.test(path)) {
    failSession('expired', '登录已失效，请重新登录');
  }
}
