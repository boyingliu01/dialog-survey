import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAck,
  buildWebSocketUrl,
  getConnectionToken,
  parseMessage,
  sendAck,
} from '../src/integrations/dingtalk/stream-protocol.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

describe('stream protocol helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds a WebSocket URL with an encoded ticket', () => {
    expect(buildWebSocketUrl({ endpoint: 'wss://x/connect', ticket: 'a b&c' })).toBe(
      'wss://x/connect?ticket=a%20b%26c'
    );
  });

  it('parses a frame and rejects malformed JSON', () => {
    const parsed = parseMessage(JSON.stringify({ headers: { messageId: 'm-1' } }));
    expect(parsed.headers.messageId).toBe('m-1');
    expect(() => parseMessage('not json')).toThrow();
  });

  it('builds an ACK frame for a message id', () => {
    expect(buildAck('m-1')).toEqual({
      code: 200,
      headers: { messageId: 'm-1' },
      message: 'OK',
      data: '{}',
    });
  });

  it('ignores ACK when the socket is null or not open', () => {
    const send = vi.fn();
    expect(() => sendAck(null, 'm-1')).not.toThrow();
    sendAck({ readyState: 0, send } as never, 'm-1');
    expect(send).not.toHaveBeenCalled();
  });

  it('fetches a connection token and rejects an invalid response', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ endpoint: 'wss://x', ticket: 't' }),
    }) as unknown as typeof fetch;
    expect(
      await getConnectionToken({ clientId: 'id', clientSecret: 'secret' }) // pragma: allowlist secret
    ).toEqual({
      endpoint: 'wss://x',
      ticket: 't',
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ error: 'invalid' }),
    }) as unknown as typeof fetch;
    await expect(
      getConnectionToken({ clientId: 'id', clientSecret: 'secret' }) // pragma: allowlist secret
    ).rejects.toThrow('endpoint or ticket missing');
  });
});
