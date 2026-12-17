import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Behavioural cover for `DingTalkMessageSender`.
 *
 * The existing `dingtalk-services.test.ts` only greps the source for method
 * names, so none of the batch/retry logic was ever executed by a test. That
 * matters here: the token-expiry retry is what keeps a 100-user batch from
 * failing wholesale when the cached token has aged out, and a mutant that dropped
 * one of the two expiry errcodes survived every existing test.
 */

const getAccessToken = vi.fn();
const invalidateToken = vi.fn();

vi.mock('../src/integrations/dingtalk/token-manager.js', () => ({
  tokenManager: {
    getAccessToken: () => getAccessToken() as Promise<string>,
    invalidateToken: () => {
      invalidateToken();
    },
  },
}));

const { DingTalkMessageSender } = await import('../src/integrations/dingtalk/message-sender.js');

/**
 * A complete `Response` double.
 *
 * The previous inline mocks cast `{ json }` to `Response` with `as`, which lied
 * about two fields the sender now reads: `ok` (absent => falsy, so every mock
 * looked like an HTTP error) and `text()` (used to quote a non-2xx body). An
 * incomplete double is how a test passes against code that cannot work — the
 * cast is what hid it, so the helper builds the whole shape and the cast goes.
 */
function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; statusText?: string; text?: string } = {}
): Response {
  const ok = init.ok ?? true;
  const status = init.status ?? (ok ? 200 : 500);
  return {
    ok,
    status,
    statusText: init.statusText ?? (ok ? 'OK' : 'Internal Server Error'),
    json: async () => body,
    text: async () => init.text ?? '',
  } as unknown as Response;
}

const ok = (task_id: number | string) => ({
  errcode: 0,
  errmsg: 'ok',
  task_id,
});

describe('DingTalkMessageSender', () => {
  beforeEach(() => {
    getAccessToken.mockReset().mockResolvedValue('tok');
    invalidateToken.mockReset();
    vi.stubEnv('DINGTALK_AGENT_ID', 'agent-1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('token expiry', () => {
    it.each([400014, 40014])('retries once after errcode %i and then succeeds', async (code) => {
      // Both codes mean "the token is stale": the batch was fine, only the
      // credential was. Dropping either one turns a recoverable send into a
      // whole-batch failure.
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({ errcode: code, errmsg: 'token expired' }))
        .mockResolvedValueOnce(jsonResponse(ok(42)));

      const result = await new DingTalkMessageSender().sendTextMessage(['u1'], 'hello');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(invalidateToken).toHaveBeenCalledTimes(1);
      expect(result.successCount).toBe(1);
      expect(result.failedUserIds).toEqual([]);
      expect(result.taskId).toBe('42');
    });

    it('gives up after three expiry responses and reports every user as failed', async () => {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(jsonResponse({ errcode: 400014, errmsg: 'expired' }));

      const result = await new DingTalkMessageSender().sendTextMessage(['u1', 'u2'], 'hello');

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual(['u1', 'u2']);
    });
  });

  describe('transport failures', () => {
    // Gate 4 flagged postAsyncSend as `missing-error-handling`: a non-2xx answer
    // has no `errcode`, so downstream `errcode !== 0` produced an allFailed batch
    // whose message was `undefined` — a gateway timeout was indistinguishable from
    // a rejected payload. These pin the translation.
    it('reports the HTTP status and body when the endpoint answers non-2xx', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(null, {
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          text: 'upstream boom',
        })
      );

      const result = await new DingTalkMessageSender().sendTextMessage(['u1'], 'hello');

      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual(['u1']);
      // `errors` is { userId, error }[] — asserting on the message keeps the
      // diagnostic itself under test, not just the failure count.
      const message = result.errors?.map((e) => e.error).join(' ') ?? '';
      expect(message).toContain('502');
      expect(message).toContain('upstream boom');
    });

    it('reports a network rejection as a batch failure', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));

      const result = await new DingTalkMessageSender().sendTextMessage(['u1'], 'hello');

      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual(['u1']);
      expect(result.errors?.[0].error).toContain('Network request failed: network down');
    });
    it('reports a 2xx whose body is not JSON as a failure, not an escape', async () => {
      const badJson = {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => '',
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      } as unknown as Response;
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(badJson);

      const result = await new DingTalkMessageSender().sendTextMessage(['u1'], 'hello');

      // The point: this must NOT throw out of sendTextMessage, or one malformed
      // response aborts an entire plan send.
      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual(['u1']);
    });
  });

  describe('failures', () => {
    it('reports a non-zero errcode against every user in the batch', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse({ errcode: 88, errmsg: 'rate limited' })
      );

      const result = await new DingTalkMessageSender().sendTextMessage(['u1', 'u2'], 'hello');

      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual(['u1', 'u2']);
      expect(result.errors).toEqual([
        { userId: 'u1', error: 'rate limited' },
        { userId: 'u2', error: 'rate limited' },
      ]);
      // A business error is not retried -- only an expired token is.
      expect(invalidateToken).not.toHaveBeenCalled();
    });

    it('fails the batch without calling DingTalk when the agent id is missing', async () => {
      vi.stubEnv('DINGTALK_AGENT_ID', '');
      const fetchMock = vi.spyOn(globalThis, 'fetch');

      const result = await new DingTalkMessageSender().sendTextMessage(['u1'], 'hello');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.failedUserIds).toEqual(['u1']);
      expect(result.errors?.[0].error).toContain('DINGTALK_AGENT_ID');
    });
  });

  describe('batches', () => {
    it('splits over the 100-user limit and totals the results', async () => {
      // 250 users = 3 batches. The task id must come from the LAST batch that
      // reported one, and the per-batch failures must all be collected.
      const batchSizes: number[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(((_url, init) => {
        const body = JSON.parse(String((init as RequestInit).body)) as { userid_list: string };
        const size = body.userid_list.split(',').length;
        batchSizes.push(size);
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ok(size),
        } as Response);
      }) as typeof fetch);

      const users = Array.from({ length: 250 }, (_, i) => `u${i}`);
      const result = await new DingTalkMessageSender().sendTextMessage(users, 'hello');

      expect(batchSizes).toEqual([100, 100, 50]);
      expect(result.successCount).toBe(250);
      expect(result.failedUserIds).toEqual([]);
      expect(result.taskId).toBe('50');
    }, 10_000);

    it('sends an empty batch list as an empty success, not a failure', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch');

      const result = await new DingTalkMessageSender().sendTextMessage([], 'hello');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.successCount).toBe(0);
      expect(result.failedUserIds).toEqual([]);
    });
  });
});
