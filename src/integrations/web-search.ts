/**
 * Minimal web search for the interview host.
 *
 * The LLM proxy exposes tool calling but no search backend, and the container has
 * outbound internet. Bing's RSS endpoint gives us title/link/snippet without an
 * API key, which is enough to answer "what is X?" follow-ups from the interviewee
 * (issue: the host said it did not know xp-gate and the interview stalled).
 *
 * Kept dependency-free and small: this is a best-effort lookup, not a search
 * product. Failures degrade to an empty result so the interview can continue.
 */

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Characters worth decoding in Bing RSS titles/descriptions. */
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

/** Decode the small set of XML entities Bing emits. */
function decodeEntities(text: string): string {
  return text.replace(/&(#?\w+);/g, (whole, name: string) => ENTITIES[name] ?? whole);
}

/** Strip markup from an RSS description without pulling in an HTML parser. */
function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, '').trim();
}

/**
 * Parse Bing's RSS channel into results. Tolerates missing fields and returns an
 * empty array for anything that is not an RSS feed, so a proxy error page never
 * becomes fake search results.
 */
export function parseBingRss(xml: string): WebSearchResult[] {
  if (!xml.includes('<rss') || !xml.includes('<item>')) return [];
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
  const results: WebSearchResult[] = [];
  for (const item of items) {
    const title = item.match(/<title>([\s\S]*?)<\/title>/)?.[1];
    const url = item.match(/<link>([\s\S]*?)<\/link>/)?.[1];
    const snippet = item.match(/<description>([\s\S]*?)<\/description>/)?.[1];
    if (!title || !url) continue;
    results.push({
      title: decodeEntities(stripTags(title)),
      url: decodeEntities(stripTags(url)),
      snippet: decodeEntities(stripTags(snippet ?? '')),
    });
  }
  return results;
}

/** Render results as a compact block for the model's tool-result message. */
export function formatSearchResults(results: WebSearchResult[]): string {
  if (results.length === 0) return '联网搜索未找到相关结果。';
  return results
    .slice(0, 5)
    .map((r, i) => `${i + 1}. ${r.title}\n   链接：${r.url}\n   摘要：${r.snippet}`)
    .join('\n');
}

/** Timeout for the lookup so a slow search cannot stall an interview turn. */
const SEARCH_TIMEOUT_MS = 8000;

/**
 * Run one Bing RSS search. Never throws: transport failures and non-2xx answers
 * return an empty list, which the caller formats as "no results" and continues.
 */
export async function webSearch(query: string): Promise<WebSearchResult[]> {
  if (!query.trim()) return [];
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query.trim())}`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0 (dialog-survey interview host)' },
    });
    if (!response.ok) return [];
    return parseBingRss(await response.text());
  } catch {
    return [];
  }
}
