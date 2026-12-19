import { debug, error } from '../../utils/logger.js';

/** The 1:1 send response body. */
interface BatchSendResponse {
  code?: string;
  message?: string;
  processQueryKey?: string;
  result?: { processQueryKey?: string };
}

/** Outcome of a proactive single-chat send. */
export interface SingleChatSendResult {
  success: boolean;
  processQueryKey?: string | undefined;
  error?: string | undefined;
}

/** The batch-send endpoint for a 1:1 robot chat. */
const BATCH_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend';

/** POST one message to a user's 1:1 chat with the robot. */
async function postBatchSend(
  robotCode: string,
  userId: string,
  msgKey: string,
  msgParam: string,
  accessToken: string
): Promise<{ ok: boolean; status: number; data: BatchSendResponse }> {
  return requestBatchSend(accessToken, { robotCode, userIds: [userId], msgKey, msgParam });
}

async function requestBatchSend(
  accessToken: string,
  payload: { robotCode: string; userIds: string[]; msgKey: string; msgParam: string }
): Promise<{ ok: boolean; status: number; data: BatchSendResponse }> {
  try {
    const response = await fetch(BATCH_SEND_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify(payload),
    });
    return { ok: response.ok, status: response.status, data: await readBatchSendBody(response) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, data: { message: `Network request failed: ${message}` } };
  }
}

/**
 * Parse the batch-send body, degrading to `{}` rather than throwing.
 *
 * A non-2xx from a gateway is frequently HTML, not JSON, and `response.json()`
 * then throws a SyntaxError that escapes `sendSingleChat` entirely — the caller
 * gets a rejected promise instead of `{ success: false, error }`, which is the
 * same defect already fixed in `message-sender.ts#postAsyncSend`. `{}` is the
 * right degradation because `failureReason` already answers for a non-ok status
 * with `HTTP <status>`, so no information is lost when the body is unreadable.
 */
async function readBatchSendBody(response: Response): Promise<BatchSendResponse> {
  try {
    return (await response.json()) as BatchSendResponse;
  } catch {
    return {} as BatchSendResponse;
  }
}

/**
 * True when the response reports a business-level error.
 *
 * The empty string counts as success because some responses send `code: ''`
 * rather than omitting the field.
 */
function isBusinessError(code: string | undefined): boolean {
  return code !== undefined && code !== '0' && code !== '';
}

/**
 * Why the send failed, or undefined when it succeeded.
 *
 * Both signals count: an HTTP failure, AND a 2xx carrying a non-zero `code`.
 * DingTalk answers 200 with a business error code often enough that checking
 * `response.ok` alone reports success for messages that were never delivered.
 */
function failureReason(ok: boolean, status: number, data: BatchSendResponse): string | undefined {
  if (ok && !isBusinessError(data.code)) return undefined;
  return data.message || `HTTP ${status}`;
}

/**
 * Outbound message operations for the Stream client.
 *
 * Extracted from `DingTalkStreamClient` so the HTTP send concern — session
 * webhook replies and proactive 1:1 robot sends — is testable without opening a
 * socket. The robot code is injected because it is the only config the senders
 * need and it is constant for the client's lifetime.
 */
export class StreamMessageSender {
  constructor(private readonly robotCode: string | undefined) {}

  /** Send text through a session webhook (reply in an existing conversation). */
  async sendText(sessionWebhook: string, content: string): Promise<void> {
    if (!sessionWebhook) {
      throw new Error('sessionWebhook is required');
    }
    if (!content) {
      throw new Error('content is required');
    }

    const body = {
      msgtype: 'text',
      text: { content },
    };

    const response = await fetch(sessionWebhook, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`Failed to send message: ${response.status} ${response.statusText}`);
    }

    debug('Sent text message', {
      sessionWebhook,
      contentLength: content.length,
    });
  }

  /** Send proactive 1:1 text via Robot API (needs Robot.SingleChat.ReadWrite). */
  async sendSingleChatText(
    userId: string,
    content: string,
    accessToken: string
  ): Promise<SingleChatSendResult> {
    return this.sendSingleChat(userId, 'sampleText', JSON.stringify({ content }), accessToken);
  }

  /** Send proactive 1:1 markdown via Robot API. */
  async sendSingleChatMarkdown(
    userId: string,
    title: string,
    text: string,
    accessToken: string
  ): Promise<SingleChatSendResult> {
    return this.sendSingleChat(
      userId,
      'sampleMarkdown',
      JSON.stringify({ title, text }),
      accessToken
    );
  }

  private async sendSingleChat(
    userId: string,
    msgKey: string,
    msgParam: string,
    accessToken: string
  ): Promise<SingleChatSendResult> {
    const robotCode = this.robotCode;
    if (!robotCode) return { success: false, error: 'robotCode not configured' };

    const { ok, status, data } = await postBatchSend(
      robotCode,
      userId,
      msgKey,
      msgParam,
      accessToken
    );
    const failure = failureReason(ok, status, data);
    if (failure) {
      error('Single chat send failed', { userId, code: data.code, message: data.message });
      return { success: false, error: failure };
    }

    // The key arrives at the top level in most responses and nested under
    // `result` in others; either is the same handle for polling the send.
    const processQueryKey = data.processQueryKey || data.result?.processQueryKey || undefined;
    debug('Single chat message sent', { userId, processQueryKey });
    return { success: true, processQueryKey };
  }
}

/** Module-level factory, kept outside any class body. */
export function createStreamMessageSender(robotCode: string | undefined): StreamMessageSender {
  return new StreamMessageSender(robotCode);
}
