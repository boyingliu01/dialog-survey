import { WebSocket } from 'ws';
import { debug, error } from '../../utils/logger.js';
import type { StreamMessage } from '../../utils/stream-message-utils.js';

export interface DingTalkStreamConfig {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
}

export interface ConnectionToken {
  endpoint: string;
  ticket: string;
}

/**
 * Wire envelope for a DingTalk Stream frame. Structurally identical to the
 * service-layer `StreamMessage`; aliased rather than redeclared so the two
 * layers cannot drift apart.
 */
export type DingTalkMessage = StreamMessage;

export interface AckResponse {
  code: number;
  headers: {
    messageId: string;
  };
  message: string;
  data: string;
}

/**
 * Open a Stream connection slot and return its endpoint and ticket.
 *
 * A non-2xx is turned into an error here rather than returned: the caller has no
 * meaningful fallback without an endpoint, and the status line is the only
 * diagnostic DingTalk gives for a bad app key.
 */
async function requestConnectionToken(config: DingTalkStreamConfig): Promise<ConnectionToken> {
  const response = await fetch('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      subscriptions: [{ topic: '/v1.0/im/bot/messages/get', type: 'CALLBACK' }],
      ua: 'bot',
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to get connection token: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as ConnectionToken;
}

/** Get a connection token, validating it and logging failures. */
export async function getConnectionToken(config: DingTalkStreamConfig): Promise<ConnectionToken> {
  try {
    const data = await requestConnectionToken(config);
    if (!data.endpoint || !data.ticket) {
      throw new Error('endpoint or ticket missing in response');
    }
    debug('Got connection token', { endpoint: data.endpoint });
    return data;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    error('Failed to get connection token', { error: errMsg });
    throw err;
  }
}

/** Build the WebSocket URL from a connection token. */
export function buildWebSocketUrl(token: ConnectionToken): string {
  return `${token.endpoint}?ticket=${encodeURIComponent(token.ticket)}`;
}

/** Parse an inbound WebSocket frame. */
export function parseMessage(data: string): DingTalkMessage {
  return JSON.parse(data) as DingTalkMessage;
}

/** Build the ACK frame for a received message id. */
export function buildAck(messageId: string): AckResponse {
  return {
    code: 200,
    headers: {
      messageId,
    },
    message: 'OK',
    data: '{}',
  };
}

/** Acknowledge a message on the socket, if it is still open. */
export function sendAck(ws: WebSocket | null, messageId: string): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }

  const ack = buildAck(messageId);
  ws.send(JSON.stringify(ack));
  debug('Sent ACK', { messageId });
}
