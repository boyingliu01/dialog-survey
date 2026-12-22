import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleLLM } from '../src/integrations/llm/openai-compatible.js';

/**
 * The primary free model is local-deepseek-flash; the others are fallbacks for
 * when it is busy or errors. A failed primary must transparently fall through
 * to the next model rather than failing the whole interview turn.
 */
describe('model fallback chain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('tries fallback models when the primary returns an error', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: async () => 'busy',
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: 'fallback answer' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      } as Response);

    const llm = new OpenAICompatibleLLM({
      apiKey: 'k',
      baseUrl: 'https://test.api.com/v1/chat/completions',
      model: 'local-deepseek-flash',
      fallbackModels: ['local-qwen3.8-27b'],
    });
    // Disable retry so the 503 goes straight to fallback.
    vi.stubEnv('LLM_TIMEOUT', '30000');
    const result = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });

    expect(result.content).toBe('fallback answer');
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(String(c[1]?.body)));
    // The primary may be retried (503 is retryable) before the fallback is tried.
    expect(bodies[0]?.model).toBe('local-deepseek-flash');
    expect(bodies.some((b) => b.model === 'local-qwen3.8-27b')).toBe(true);
  });
});
