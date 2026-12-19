import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamMessageSender } from '../src/integrations/dingtalk/stream-message-sender.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

describe('StreamMessageSender', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects a missing webhook or empty content before fetching', async () => {
    const sender = new StreamMessageSender('robot');
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(sender.sendText('', 'hello')).rejects.toThrow('sessionWebhook is required');
    await expect(sender.sendText('https://example.com', '')).rejects.toThrow('content is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts a text body to the session webhook', async () => {
    const sender = new StreamMessageSender('robot');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;

    await sender.sendText('https://example.com/hook', 'hello');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/hook',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ msgtype: 'text', text: { content: 'hello' } }),
      })
    );
  });

  it('refuses a single-chat send when no robotCode was configured', async () => {
    const sender = new StreamMessageSender(undefined);
    const result = await sender.sendSingleChatText('user-1', 'hello', 'token');
    expect(result).toEqual({ success: false, error: 'robotCode not configured' });
  });

  it('reads the processQueryKey from a nested batch-send result', async () => {
    const sender = new StreamMessageSender('robot');
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ code: '0', result: { processQueryKey: 'nested-key' } }),
    }) as unknown as typeof fetch;

    const result = await sender.sendSingleChatMarkdown('user-1', 'title', 'text', 'token');

    expect(result).toEqual({ success: true, processQueryKey: 'nested-key' });
  });
});
