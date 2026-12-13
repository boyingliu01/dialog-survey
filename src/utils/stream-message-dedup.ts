import { error, info } from './logger.js';
import {
  type ParsedStreamMessage,
  type StreamMessage,
  parseStreamMessage,
} from './stream-message-utils.js';

/**
 * Bounded LRU-ish cache of recently seen inbound message ids.
 *
 * Extracted from `StreamMessageService` (2026-12-07), which carried this state
 * plus the whole interview lifecycle in one 24-method class. The cache has no
 * dependency on the service, the graph, or Prisma — it is a data structure with
 * one policy — so it is the cheapest part of that class to separate, and doing
 * so is what makes the eviction rule testable without constructing a service.
 *
 * "LRU-ish" rather than LRU on purpose: insertion timestamps are used and the
 * oldest is dropped when the size cap is exceeded, so a burst of duplicates of
 * ONE id does not refresh its position the way a true LRU would. That is the
 * behaviour the service had before the extraction, and changing it here would
 * be a silent semantic change hidden inside a refactor.
 */
export class StreamMessageDedupCache {
  private readonly seen = new Map<string, number>();

  /**
   * Record `messageId` and report whether it had already been seen.
   *
   * Returns `false` for a message with NO id: without one there is nothing to
   * compare, and treating "no id" as "already seen" would drop every such
   * message — the failure mode that loses a user's answer silently.
   */
  remember(messageId: string | undefined): boolean {
    if (!messageId) return false;
    if (this.seen.has(messageId)) {
      info('Skipping duplicate message', { messageId });
      return true;
    }
    this.seen.set(messageId, Date.now());
    this.evictOldest();
    return false;
  }

  /** Current size. Exposed so the eviction cap can be asserted rather than assumed. */
  get size(): number {
    return this.seen.size;
  }

  /** Drop the least recently inserted id once the cache is over its cap. */
  private evictOldest(): void {
    if (this.seen.size <= DEDUP_CACHE_SIZE) return;
    const oldest = [...this.seen.entries()].sort((a, b) => a[1] - b[1])[0];
    if (oldest) this.seen.delete(oldest[0]);
  }
}

/**
 * How many ids to keep.
 *
 * DingTalk redelivers a message when its ack is slow, and that retry window is
 * seconds — 1000 ids is far more history than a few seconds of traffic produces,
 * while keeping the map small enough that the O(n log n) sort in `evictOldest`
 * is paid at most once per insert over the cap.
 */
export const DEDUP_CACHE_SIZE = 1000;

/** A message that may proceed, or the refusal the caller returns verbatim. */
export type AdmissionResult = { parsed: ParsedStreamMessage } | { success: false; error: string };

/**
 * Parse, validate and de-duplicate one inbound Stream message.
 *
 * Extracted from `StreamMessageService` (2026-12-07) as ONE unit rather than
 * three: the ordering is the contract. Parsing before the dedup check means a
 * malformed redelivery cannot poison the cache with an id it would then reject
 * forever, and validating before de-duplicating means a duplicate of an EMPTY
 * message reports the empty-content reason rather than "duplicate", which is what
 * an operator chasing a lost answer needs to see.
 */
export function admitStreamMessage(
  message: { data: string; headers: { messageId: string } },
  cache: StreamMessageDedupCache
): AdmissionResult {
  const parsed = parseStreamMessage(message as StreamMessage);
  if (!parsed) {
    error('Message parse failed - invalid format', { data: message.data?.substring(0, 200) });
    return { success: false, error: 'Invalid message format' };
  }

  const unusable = unusableMessage(parsed);
  if (unusable) return unusable;

  if (cache.remember(parsed.messageId)) {
    return { success: false, error: 'Duplicate message' };
  }
  return { parsed };
}

/**
 * Reject a message that parsed but cannot drive a turn.
 *
 * Issue #221: a message with no text must be REJECTED here, not silently dropped
 * downstream — the user otherwise gets an LLM apology and loses the turn.
 */
function unusableMessage(parsed: ParsedStreamMessage): { success: false; error: string } | null {
  if (!parsed.userId || !parsed.content) {
    error('Message missing required fields', {
      userId: parsed.userId,
      content: parsed.content?.substring(0, 100),
    });
    return { success: false, error: 'Missing userId or content' };
  }
  if (parsed.content.trim()) return null;
  info('Skipping empty message', { userId: parsed.userId });
  return { success: false, error: 'Empty message content' };
}
