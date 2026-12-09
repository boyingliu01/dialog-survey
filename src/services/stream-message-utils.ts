import { error, info } from '../utils/logger.js';

export interface StreamMessage {
  specVersion: string;
  type: string;
  headers: {
    topic: string;
    messageId: string;
    time: string;
  };
  data: string;
}

export interface ParsedStreamMessage {
  userId: string;
  content: string;
  sessionWebhook: string;
  messageId: string;
}

export interface ProcessResult {
  success: boolean;
  response?: string;
  error?: string;
}

/** One segment of a DingTalk richText payload; pictures/voice carry no `text`. */
interface RichTextSegment {
  text?: unknown;
  richText?: unknown;
  content?: unknown;
}

/** Subset of the DingTalk bot message payload that the interview bot reads. */
export interface DingTalkMessagePayload {
  senderStaffId?: unknown;
  sessionWebhook?: unknown;
  text?: { content?: unknown } | null;
  content?: unknown;
  markdown?: { text?: unknown } | null;
}

/**
 * Deepest nesting `richTextToPlain` will walk before giving up.
 *
 * DingTalk rich-text payloads are at most a handful of levels deep; the limit
 * exists so a malformed or hostile payload cannot exhaust the stack.
 */
const RICH_TEXT_MAX_DEPTH = 32;

/**
 * Unwraps a single rich-text segment into text, or '' when it has none.
 *
 * Kept separate from the recursive walker so each function answers one
 * question: this one "what text does this segment carry?", the walker "in what
 * order do I visit containers?".
 */
function segmentToPlain(segment: RichTextSegment): string {
  if (typeof segment.text === 'string') return segment.text;
  if (typeof segment.content === 'string') return segment.content;
  return '';
}

/** Nested container a segment may hold (`richText` or `content` arrays). */
function segmentChild(segment: RichTextSegment): unknown[] | null {
  if (Array.isArray(segment.richText)) return segment.richText;
  if (Array.isArray(segment.content)) return segment.content;
  return null;
}

/**
 * Flattens DingTalk rich-text segments into plain text.
 *
 * A richText message carries `content: { richText: [...] }` and each segment is
 * either a plain string or an object with a `text` field. Picture/voice
 * segments carry no `text` and are dropped rather than stringified.
 *
 * Depth is bounded, and `ancestors` holds only the objects on the CURRENT
 * recursion path -- not everything visited so far. A payload that reuses one
 * segment object in two branches is a normal DAG and must yield its text twice;
 * only true cycles (an object containing itself) are cut. Tracking every
 * visited object instead would silently swallow the second occurrence, which is
 * indistinguishable from data loss.
 */
function richTextToPlain(value: unknown, depth = 0, ancestors = new WeakSet<object>()): string {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return '';
  if (depth >= RICH_TEXT_MAX_DEPTH || ancestors.has(value)) return '';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => richTextToPlain(item, depth + 1, ancestors)).join('');
    }

    const segment = value as RichTextSegment;
    const child = segmentChild(segment);
    return child ? richTextToPlain(child, depth + 1, ancestors) : segmentToPlain(segment);
  } finally {
    // Leaving the path: a sibling may legitimately contain the same object.
    ancestors.delete(value);
  }
}

/** Reads `obj.key` only when `obj` is a non-null object; otherwise undefined. */
function fieldOf(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  return (obj as Record<string, unknown>)[key];
}

/**
 * Raw text of one candidate field, or '' when the field carries none.
 *
 * Strings are their own text; anything else (a richText wrapper) is walked.
 * The text is NOT trimmed: deciding whether an answer is "blank" belongs to the
 * caller, which reports it as 'Empty message content'. Normalising here would
 * make that guard unreachable and misreport blank answers as missing fields.
 */
function candidateText(value: unknown): string {
  return typeof value === 'string' ? value : richTextToPlain(value);
}

/** Fields that may carry the answer, in the order DingTalk sends them. */
const CONTENT_CANDIDATES = [
  { field: 'text', key: 'content' },
  { field: 'content', key: null },
  { field: 'markdown', key: 'text' },
] as const satisfies readonly {
  field: keyof DingTalkMessagePayload;
  key: string | null;
}[];

/**
 * Extracts the user's plain-text answer from a DingTalk bot message payload.
 *
 * Handles `text` (plain), `content.richText` (pasted/formatted text) and
 * `markdown`. Returns '' only when no field carries a string at all (image,
 * voice, file), so the caller can tell "nothing to read" from "the user sent
 * only whitespace".
 *
 * A non-blank field always wins; when every populated field is blank, the first
 * one is returned as-is. Blank is not the same as absent: the caller's
 * 'Empty message content' guard exists precisely for it, and collapsing it to
 * '' here would report it as a missing field instead.
 */
export function extractMessageContent(data: DingTalkMessagePayload): string {
  let fallback = '';
  for (const { field, key } of CONTENT_CANDIDATES) {
    const raw = key === null ? data[field] : fieldOf(data[field], key);
    const text = candidateText(raw);
    if (text.trim()) return text;
    if (!fallback && text) fallback = text;
  }
  return fallback;
}

/**
 * Parses a DingTalk bot message into the fields the interview bot needs.
 *
 * An unreadable payload (image, voice, file) yields `content: ''`, which the
 * caller's existing guards report as empty rather than letting "[object Object]"
 * reach the interview.
 */
export function parseStreamMessage(message: StreamMessage): ParsedStreamMessage | null {
  try {
    const data = JSON.parse(message.data) as DingTalkMessagePayload;
    const content = extractMessageContent(data);

    return {
      userId: typeof data.senderStaffId === 'string' ? data.senderStaffId : '',
      content: content,
      sessionWebhook: typeof data.sessionWebhook === 'string' ? data.sessionWebhook : '',
      messageId: message.headers.messageId,
    };
  } catch (e) {
    error('Failed to parse stream message', {
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Allowed DingTalk hostnames for SSRF protection */
export const ALLOWED_WEBHOOK_HOSTS = new Set([
  'oapi.dingtalk.com',
  'api.dingtalk.com',
  'router.dingtalk.com',
]);

/**
 * Validates that a webhook URL is from an allowed DingTalk hostname.
 * Protects against SSRF attacks via malicious URLs (e.g., file:///, http://169.254169.254/, etc.)
 */
export function isAllowedWebhookUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ALLOWED_WEBHOOK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export async function sendReply(sessionWebhook: string, content: string): Promise<boolean> {
  if (!sessionWebhook) {
    error('No sessionWebhook provided');
    return false;
  }

  info('Sending reply (exported)', {
    webhook: sessionWebhook,
    contentLength: content.length,
  });

  try {
    const body = {
      msgtype: 'text',
      text: { content },
    };

    const response = await fetch(sessionWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const responseText = await response.text();
      error('Failed to send reply', {
        status: response.status,
        statusText: response.statusText,
        webhook: sessionWebhook,
        responseText: responseText.substring(0, 200),
      });
      return false;
    }

    info('Reply sent', {
      webhook: sessionWebhook,
      contentLength: content.length,
    });
    return true;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    error('Failed to send reply', { error: errMsg });
    return false;
  }
}
