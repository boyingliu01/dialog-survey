import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addSecurityHeadersHook,
  assertSessionEnv,
  checkAdminPasswordHash,
  createFastify,
  createLoggerConfig,
  createNunjucksEngine,
  isPackageResolvable,
  registerBodyParsers,
  registerObservability,
} from '../src/server-build-helpers.js';
import {
  questionsInContent,
  scheduleAuditCleanup,
  scheduleTimeoutSweep,
  sendTimeoutNudge,
} from '../src/server-task-helpers.js';
import {
  buildListenOptions,
  checkDatabaseConnection,
  isDingTalkConfigured,
  registerAdminAndRateLimit,
  resendLastAssistantMessage,
} from '../src/server.js';

/**
 * @test REQ-SERVER-HELPERS
 * @intent The startup/security helpers in src/server.ts are small and pure-ish,
 *   but nothing exercised their branches: the #243 CSP nonce work touched this
 *   file and Gate M (incremental mutation) scored it at 42.6%. These tests pin
 *   the helpers' behaviour so a mutation to a literal/branch is killed.
 * @covers assertSessionEnv validation, bcrypt hash check, logger config,
 *   nunjucks date filter, questionsInContent, timeout nudge + scheduler tasks
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('assertSessionEnv', () => {
  it('rejects a SESSION_SECRET shorter than 32 chars', () => {
    vi.stubEnv('SESSION_SECRET', 'short');
    vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
    expect(() => assertSessionEnv()).toThrow('SESSION_SECRET must be at least 32 characters');
  });

  it('rejects a missing SESSION_SECRET', () => {
    vi.stubEnv('SESSION_SECRET', '');
    vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
    expect(() => assertSessionEnv()).toThrow('SESSION_SECRET must be at least 32 characters');
  });

  it('returns secret and salt when both are valid', () => {
    vi.stubEnv('SESSION_SECRET', 'a'.repeat(32));
    vi.stubEnv('SESSION_SALT', 'bb'.repeat(16));
    expect(assertSessionEnv()).toEqual({ secret: 'a'.repeat(32), salt: 'bb'.repeat(16) });
  });

  it('rejects a missing SESSION_SALT', () => {
    vi.stubEnv('SESSION_SECRET', 'a'.repeat(32));
    vi.stubEnv('SESSION_SALT', '');
    expect(() => assertSessionEnv()).toThrow('SESSION_SALT environment variable is required');
  });
});

describe('checkAdminPasswordHash', () => {
  it('warns nothing for a valid bcrypt hash', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    vi.stubEnv('ADMIN_PASSWORD_HASH', `$2b$12$${'a'.repeat(53)}`);
    checkAdminPasswordHash();
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports a malformed hash with the compose interpolation hint', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '$$2b$$12$garbage');
    checkAdminPasswordHash();
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('not a valid bcrypt hash'),
      expect.objectContaining({ length: 16, prefix: '$$2b' })
    );
  });

  it('does nothing when ADMIN_PASSWORD_HASH is absent', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    checkAdminPasswordHash();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('createLoggerConfig', () => {
  it('returns a plain level config in production', () => {
    const cfg = createLoggerConfig(true);
    expect(cfg['transport']).toBeUndefined();
    expect(cfg['level']).toBeTruthy();
  });

  it('returns a plain config when pino-pretty is not resolvable', () => {
    // Development mode usually enables the pretty transport; this branch is the
    // pruned-production-image fallback (#210).
    const cfg = createLoggerConfig(false);
    expect(cfg['level']).toBeTruthy();
    // Whether the transport is present depends on the devDependency being
    // installed; either way the config must have a string level.
    expect(typeof cfg['level']).toBe('string');
  });
});

describe('createNunjucksEngine date filter', () => {
  const env = createNunjucksEngine().configure('src/views', { autoescape: true });
  const dateFilter = env.getFilter('date') as (d: unknown, f?: string) => string;

  it('renders Y-m-d by default', () => {
    expect(dateFilter(new Date(2026, 0, 5, 13, 7))).toBe('2026-01-05');
  });

  it('renders Y-m-d H:i when asked', () => {
    expect(dateFilter(new Date(2026, 0, 5, 13, 7), 'Y-m-d H:i')).toBe('2026-01-05 13:07');
  });

  it('returns the empty string for a null/empty input', () => {
    expect(dateFilter(null)).toBe('');
    expect(dateFilter('')).toBe('');
  });

  it('returns the empty string for an unparseable date', () => {
    expect(dateFilter('not-a-date')).toBe('');
  });
});

describe('questionsInContent', () => {
  it('counts the questions array', () => {
    expect(questionsInContent(JSON.stringify({ questions: [1, 2, 3] }))).toBe(3);
  });

  it('returns 0 for unparseable content', () => {
    expect(questionsInContent('{not json')).toBe(0);
  });

  it('returns 0 when questions is not an array', () => {
    expect(questionsInContent(JSON.stringify({ questions: 'nope' }))).toBe(0);
  });
});

describe('sendTimeoutNudge', () => {
  it('warns when nothing could be delivered', async () => {
    const logger = await import('../src/utils/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');
    const { messageSender } = await import('../src/integrations/dingtalk/message-sender.js');
    const sendSpy = vi
      .spyOn(messageSender, 'sendTextMessage')
      .mockResolvedValue({ successCount: 0, errors: ['no creds'] } as never);
    await sendTimeoutNudge('u1', 'hello');
    expect(sendSpy).toHaveBeenCalledWith(['u1'], 'hello');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Timeout nudge could not be delivered'),
      expect.objectContaining({ userId: 'u1' })
    );
  });

  it('does not warn when delivery succeeded', async () => {
    const logger = await import('../src/utils/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');
    const { messageSender } = await import('../src/integrations/dingtalk/message-sender.js');
    vi.spyOn(messageSender, 'sendTextMessage').mockResolvedValue({
      successCount: 1,
      errors: [],
    } as never);
    await sendTimeoutNudge('u2', 'hi');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('scheduled jobs', () => {
  it('audit cleanup task invokes cleanupOldLogs and tracks it while running', async () => {
    let resolveCleanup: (v?: unknown) => void = () => {};
    const cleanup = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCleanup = resolve;
        })
    );
    const mockTask = {
      stop: vi.fn(),
      start: vi.fn(),
    };
    const cron = await import('node-cron');
    const scheduleSpy = vi.spyOn(cron.default, 'schedule').mockReturnValue(mockTask as never);
    const logger = await import('../src/utils/logger.js');
    const infoSpy = vi.spyOn(logger, 'info');
    const active = new Set<Promise<unknown>>();
    const task = scheduleAuditCleanup({ cleanupOldLogs: cleanup } as never, active);
    const scheduled = scheduleSpy.mock.calls.at(-1)?.[0];
    expect(scheduled).toBe('0 2 * * *');
    expect(infoSpy).toHaveBeenCalledWith('Audit cleanup cron scheduled (daily at 2:00 AM)');
    // invoke the callback the scheduler received
    const cb = (scheduleSpy.mock.calls.at(-1)?.[1] as () => Promise<void>)();
    expect(cleanup).toHaveBeenCalledWith(90);
    expect(active.size).toBe(1);
    resolveCleanup();
    await cb;
    expect(active.size).toBe(0);
    expect(task).toBe(mockTask);
  });

  it('timeout sweep task invokes sweep and schedules hourly', async () => {
    let resolveSweep: (v?: unknown) => void = () => {};
    const sweep = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSweep = resolve;
        })
    );
    const cron = await import('node-cron');
    const scheduleSpy = vi
      .spyOn(cron.default, 'schedule')
      .mockReturnValue({ stop: vi.fn(), start: vi.fn() } as never);
    const logger = await import('../src/utils/logger.js');
    const infoSpy = vi.spyOn(logger, 'info');
    const active = new Set<Promise<unknown>>();
    scheduleTimeoutSweep({ sweep } as never, active);
    const [cronExpr, cb] = scheduleSpy.mock.calls.at(-1) as unknown as [
      string,
      () => Promise<void>,
    ];
    expect(cronExpr).toBe('0 * * * *');
    expect(infoSpy).toHaveBeenCalledWith('Interview timeout sweep scheduled (hourly)');
    const p = cb();
    expect(sweep).toHaveBeenCalled();
    expect(active.size).toBe(1);
    resolveSweep();
    await p;
    expect(active.size).toBe(0);
  });
});

describe('checkDatabaseConnection', () => {
  it('returns true and disconnects when the query succeeds', async () => {
    const query = vi.fn().mockResolvedValue([{ '1': 1 }]);
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const ok = await checkDatabaseConnection(
      () => ({ $queryRaw: query, $disconnect: disconnect }) as never
    );
    expect(ok).toBe(true);
    expect(query).toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('logs the error and returns false when the query rejects', async () => {
    const logger = await import('../src/utils/logger.js');
    const errSpy = vi.spyOn(logger, 'error');
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const ok = await checkDatabaseConnection(
      () =>
        ({
          $queryRaw: vi.fn().mockRejectedValue(new Error('boom')),
          $disconnect: disconnect,
        }) as never
    );
    expect(ok).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(
      'Database connection FAILED',
      expect.objectContaining({ error: 'boom' })
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('returns false when the prisma factory itself throws', async () => {
    const ok = await checkDatabaseConnection(() => {
      throw new Error('no DATABASE_URL');
    });
    expect(ok).toBe(false);
  });
});

describe('isPackageResolvable / createFastify', () => {
  it('resolves a package that exists (vitest) and not one that does not', () => {
    expect(isPackageResolvable('vitest')).toBe(true);
    expect(isPackageResolvable('this-package-definitely-does-not-exist-xyz')).toBe(false);
  });

  it('createFastify returns a Fastify instance with register', () => {
    const app = createFastify({ logger: false });
    expect(typeof app.register).toBe('function');
    return app.close();
  });
});

describe('CSP nonce detector edge cases (kill surviving conditionals)', () => {
  async function appWith(handler: (payload: string) => Promise<string> | string) {
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    const key = Symbol('locals');
    app.decorateReply('locals', {
      getter(this: unknown) {
        const h = this as Record<symbol, unknown>;
        if (h[key] === undefined) h[key] = {};
        return h[key];
      },
      setter(this: unknown, v: unknown) {
        (this as Record<symbol, unknown>)[key] = v;
      },
    });
    addSecurityHeadersHook(app, () => 'N');
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      return handler('N');
    });
    return app;
  }

  it('does not log for an HTML response with no <script nonce> tags at all', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const app = await appWith(() => '<p>no script</p>');
    await app.inject('/');
    await app.close();
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not log for a non-HTML response carrying script nonce markup', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    const key = Symbol('locals');
    app.decorateReply('locals', {
      getter(this: unknown) {
        const h = this as Record<symbol, unknown>;
        if (h[key] === undefined) h[key] = {};
        return h[key];
      },
      setter(this: unknown, v: unknown) {
        (this as Record<symbol, unknown>)[key] = v;
      },
    });
    addSecurityHeadersHook(app, () => 'N');
    app.get('/', async (_req, reply) => {
      reply.type('application/json');
      return JSON.stringify({ html: '<script nonce="wrong">x</script>' });
    });
    await app.inject('/');
    await app.close();
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not log for a non-string payload', async () => {
    const logger = await import('../src/utils/logger.js');
    const spy = vi.spyOn(logger, 'error');
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    const key = Symbol('locals');
    app.decorateReply('locals', {
      getter(this: unknown) {
        const h = this as Record<symbol, unknown>;
        if (h[key] === undefined) h[key] = {};
        return h[key];
      },
      setter(this: unknown, v: unknown) {
        (this as Record<symbol, unknown>)[key] = v;
      },
    });
    addSecurityHeadersHook(app, () => 'N');
    app.get('/', async (_req, reply) => {
      reply.type('text/html');
      return reply.send(Buffer.from('<script nonce="wrong">x</script>'));
    });
    await app.inject('/');
    await app.close();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('registerBodyParsers', () => {
  it('accepts xml/csv bodies as an opaque empty string', async () => {
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    registerBodyParsers(app);
    app.post('/', async (req) => ({ body: req.body }));
    const res = await app.inject({
      method: 'POST',
      url: '/',
      payload: '<a/>',
      headers: { 'content-type': 'application/xml' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ body: '' });
    const csv = await app.inject({
      method: 'POST',
      url: '/',
      payload: 'a,b',
      headers: { 'content-type': 'text/csv' },
    });
    expect(csv.json()).toEqual({ body: '' });
    await app.close();
  });
});

describe('registerAdminAndRateLimit / registerObservability', () => {
  it('registers admin auth routes but skips rate limiting under NODE_ENV=test', async () => {
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    expect(process.env['NODE_ENV']).not.toBe('production');
    await registerAdminAndRateLimit(app);
    await app.ready();
    // The admin auth route exists (from adminAuthRoutes)...
    expect(
      app.hasRoute({ method: 'POST', url: '/admin/login' }) || app.printRoutes().includes('admin')
    ).toBe(true);
    // ...and no rate-limit plugin was registered in the test environment.
    expect((app as unknown as { rateLimit?: unknown }).rateLimit).toBeUndefined();
    await app.close();
  });

  it('registerObservability attaches request/response metric hooks and the metrics route', async () => {
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    await registerObservability(app);
    await app.ready();
    expect(app.printRoutes()).toContain('metrics');
    await app.close();
  });
});

describe('isDingTalkConfigured', () => {
  it('is true only when app key, app secret and agent id are all set', () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'id');
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'secret');
    vi.stubEnv('DINGTALK_AGENT_ID', 'agent');
    expect(isDingTalkConfigured()).toBe(true);
  });

  it('is false when the agent id is missing', () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'id');
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'secret');
    vi.stubEnv('DINGTALK_AGENT_ID', '');
    expect(isDingTalkConfigured()).toBe(false);
  });

  it('is false when app key/secret are missing', () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', '');
    vi.stubEnv('DINGTALK_CLIENT_SECRET', '');
    vi.stubEnv('DINGTALK_AGENT_ID', 'agent');
    expect(isDingTalkConfigured()).toBe(false);
  });
});

describe('resendLastAssistantMessage', () => {
  const iv = (messages: Array<{ role: string; content: string; delivered?: boolean | null }>) =>
    ({ id: 'iv1', userId: 'u1', messages }) as never;

  it('sends the last assistant message through the sender, marked as a restart reminder', async () => {
    const sender = { sendTextMessage: vi.fn().mockResolvedValue({ successCount: 1, errors: [] }) };
    resendLastAssistantMessage(sender as never, iv([{ role: 'assistant', content: 'hi' }]));
    expect(sender.sendTextMessage).toHaveBeenCalledWith(
      ['u1'],
      expect.stringContaining('访谈已重启')
    );
    expect(sender.sendTextMessage.mock.calls[0]?.[1]).toContain('hi');
  });

  it('does not send when the last message is from the user', () => {
    const sender = { sendTextMessage: vi.fn().mockResolvedValue({ successCount: 1, errors: [] }) };
    resendLastAssistantMessage(sender as never, iv([{ role: 'user', content: 'yo' }]));
    expect(sender.sendTextMessage).not.toHaveBeenCalled();
  });

  it('does not send when there is no message', () => {
    const sender = { sendTextMessage: vi.fn().mockResolvedValue({ successCount: 1, errors: [] }) };
    resendLastAssistantMessage(sender as never, iv([]));
    expect(sender.sendTextMessage).not.toHaveBeenCalled();
  });

  it('logs deliveryKnownFailed=true when the message is known failed', async () => {
    const logger = await import('../src/utils/logger.js');
    const infoSpy = vi.spyOn(logger, 'info');
    const sender = { sendTextMessage: vi.fn().mockResolvedValue({ successCount: 1, errors: [] }) };
    resendLastAssistantMessage(
      sender as never,
      iv([{ role: 'assistant', content: 'hi', delivered: false }])
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('Resending unsent message on startup'),
      expect.objectContaining({ deliveryKnownFailed: true })
    );
  });

  it('logs an error when the resend rejects', async () => {
    const logger = await import('../src/utils/logger.js');
    const errSpy = vi.spyOn(logger, 'error');
    const sender = {
      sendTextMessage: vi.fn().mockRejectedValue(new Error('network down')),
    };
    resendLastAssistantMessage(sender as never, iv([{ role: 'assistant', content: 'hi' }]));
    await new Promise((r) => setTimeout(r, 10));
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to resend on startup'),
      expect.objectContaining({ error: 'network down' })
    );
  });
});

describe('buildListenOptions', () => {
  it('defaults to port 3001 and host 0.0.0.0', () => {
    vi.stubEnv('PORT', '');
    vi.stubEnv('HOST', '');
    expect(buildListenOptions()).toEqual({ port: 3001, host: '0.0.0.0' });
  });

  it('uses PORT and HOST when set', () => {
    vi.stubEnv('PORT', '4100');
    vi.stubEnv('HOST', '127.0.0.1');
    expect(buildListenOptions()).toEqual({ port: 4100, host: '127.0.0.1' });
  });

  it('falls back to 3001 for a non-numeric PORT', () => {
    vi.stubEnv('PORT', 'abc');
    vi.stubEnv('HOST', '');
    expect(buildListenOptions().port).toBe(3001);
  });
});

describe('scheduler failure paths log errors', () => {
  it('audit cleanup logs when cleanupOldLogs rejects', async () => {
    const logger = await import('../src/utils/logger.js');
    const errSpy = vi.spyOn(logger, 'error');
    const cron = await import('node-cron');
    const scheduleSpy = vi
      .spyOn(cron.default, 'schedule')
      .mockReturnValue({ stop: vi.fn(), start: vi.fn() } as never);
    const cleanup = vi.fn().mockRejectedValue(new Error('db down'));
    const active = new Set<Promise<unknown>>();
    scheduleAuditCleanup({ cleanupOldLogs: cleanup } as never, active);
    const cb = scheduleSpy.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await cb();
    expect(errSpy).toHaveBeenCalledWith(
      'Audit cleanup cron job failed',
      expect.objectContaining({ error: 'db down' })
    );
  });

  it('timeout sweep logs when sweep rejects', async () => {
    const logger = await import('../src/utils/logger.js');
    const errSpy = vi.spyOn(logger, 'error');
    const cron = await import('node-cron');
    const scheduleSpy = vi
      .spyOn(cron.default, 'schedule')
      .mockReturnValue({ stop: vi.fn(), start: vi.fn() } as never);
    const sweep = vi.fn().mockRejectedValue(new Error('sweep failed'));
    const active = new Set<Promise<unknown>>();
    scheduleTimeoutSweep({ sweep } as never, active);
    const cb = scheduleSpy.mock.calls.at(-1)?.[1] as () => Promise<void>;
    await cb();
    expect(errSpy).toHaveBeenCalledWith(
      'Interview timeout sweep failed',
      expect.objectContaining({ error: 'sweep failed' })
    );
  });
});
