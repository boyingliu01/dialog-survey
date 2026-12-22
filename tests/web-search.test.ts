import { describe, expect, it, vi } from 'vitest';
import { formatSearchResults, parseBingRss } from '../src/integrations/web-search.js';

/** A minimal Bing RSS payload with two items and XML entities to decode. */
const RSS = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>Bing</title>
<item><title>XP-Gate &amp; Quality</title><link>https://example.com/a</link><description>A quality gate toolchain.</description></item>
<item><title>Second</title><link>https://example.com/b</link><description>Second &lt;result&gt;.</description></item>
</channel></rss>`;

describe('parseBingRss', () => {
  it('extracts title/link/snippet and decodes XML entities', () => {
    const results = parseBingRss(RSS);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'XP-Gate & Quality',
      url: 'https://example.com/a',
      snippet: 'A quality gate toolchain.',
    });
    expect(results[1]?.snippet).toBe('Second <result>.');
  });

  it('returns an empty array for malformed or empty XML', () => {
    expect(parseBingRss('')).toEqual([]);
    expect(parseBingRss('<html>not rss</html>')).toEqual([]);
  });
});

describe('formatSearchResults', () => {
  it('renders results as a compact block the model can read', () => {
    const text = formatSearchResults([{ title: 'T', url: 'https://u', snippet: 'S' }]);
    expect(text).toContain('T');
    expect(text).toContain('https://u');
    expect(text).toContain('S');
  });

  it('returns a clear no-result message when nothing was found', () => {
    expect(formatSearchResults([])).toContain('未找到');
  });
});

describe('webSearch fetch', () => {
  it('uses Bing RSS and returns parsed results', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => RSS,
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { webSearch } = await import('../src/integrations/web-search.js');
    const results = await webSearch('xp-gate');
    expect(results).toHaveLength(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('bing.com');
    vi.unstubAllGlobals();
  });
});
