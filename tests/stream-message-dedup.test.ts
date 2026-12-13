import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEDUP_CACHE_SIZE, StreamMessageDedupCache } from '../src/utils/stream-message-dedup.js';

/**
 * @test REQ-DEDUP-CACHE
 * @intent 去重缓存从 `StreamMessageService` 抽出后必须行为不变——它是"消息不会被重复处理"
 *   与"没有 messageId 的消息不会被误丢"这两件事的唯一守卫。抽出前它没有任何独立测试，
 *   只有端到端路径间接覆盖。
 * @covers 首次/重复判定、无 id 的处理、上限淘汰、淘汰顺序
 */

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

describe('StreamMessageDedupCache', () => {
  let cache: StreamMessageDedupCache;

  beforeEach(() => {
    cache = new StreamMessageDedupCache();
  });

  it('reports the first sighting as new and the second as a duplicate', () => {
    expect(cache.remember('m1')).toBe(false);
    expect(cache.remember('m1')).toBe(true);
  });

  it('treats a message with NO id as new, every time', () => {
    // The failure this guards: treating "no id" as "already seen" would drop
    // EVERY message DingTalk sends without headers.messageId — silently losing
    // the user's answer, which is the worst possible outcome for this product.
    expect(cache.remember(undefined)).toBe(false);
    expect(cache.remember(undefined)).toBe(false);
    expect(cache.remember('')).toBe(false);
    // And nothing was cached, so the cache is still empty.
    expect(cache.size).toBe(0);
  });

  it('keeps distinct ids distinct', () => {
    expect(cache.remember('a')).toBe(false);
    expect(cache.remember('b')).toBe(false);
    expect(cache.remember('a')).toBe(true);
    expect(cache.size).toBe(2);
  });

  it('bounds itself at DEDUP_CACHE_SIZE by dropping the OLDEST entry', () => {
    // The cap is what keeps a long-running process from growing the map forever.
    // "Oldest" is asserted rather than assumed: filling past the cap and then
    // asking for the first id back proves which one was evicted.
    for (let i = 0; i <= DEDUP_CACHE_SIZE; i++) {
      cache.remember(`id-${i}`);
    }
    expect(cache.size).toBe(DEDUP_CACHE_SIZE);
    // id-0 was inserted first, so it is the one gone...
    expect(cache.remember('id-0')).toBe(false);
    // ...while a later id is still remembered.
    expect(cache.remember(`id-${DEDUP_CACHE_SIZE}`)).toBe(true);
  });

  it('stays bounded under sustained traffic, not just one overflow', () => {
    for (let i = 0; i < DEDUP_CACHE_SIZE * 3; i++) {
      cache.remember(`flood-${i}`);
    }
    expect(cache.size).toBeLessThanOrEqual(DEDUP_CACHE_SIZE);
  });
});
