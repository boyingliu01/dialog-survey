import { WebSocket } from 'ws';
import { error, info } from '../../utils/logger.js';
import { dingTalkCredentialsFromEnv } from './client.js';
import { type StreamCircuitBreaker, createStreamCircuitBreaker } from './stream-circuit-breaker.js';
import { type StreamEventEmitter, createStreamEventEmitter } from './stream-event-emitter.js';
import { type StreamMessageSender, createStreamMessageSender } from './stream-message-sender.js';
import {
  type DingTalkStreamConfig,
  buildWebSocketUrl,
  getConnectionToken,
  parseMessage,
  sendAck,
} from './stream-protocol.js';

export type {
  ConnectionToken,
  DingTalkMessage,
  AckResponse,
  DingTalkStreamConfig,
} from './stream-protocol.js';

export interface StreamClientOptions {
  maxReconnectAttempts?: number;
}

/** Factory seam for `DingTalkStreamClient.fromEnv`, kept outside the class body. */
export type DingTalkStreamClientFactory = (config: DingTalkStreamConfig) => DingTalkStreamClient;

/** Construct a Stream client from resolved config (module-level factory). */
export function createDingTalkStreamClient(config: DingTalkStreamConfig): DingTalkStreamClient {
  return new DingTalkStreamClient(config);
}

/** The three reasons a connect attempt must not start. */
interface ConnectGuardState {
  shuttingDown: boolean;
  connected: boolean;
  hasSocket: boolean;
  isConnecting: boolean;
}

/**
 * True when a connect attempt must not start, logging why.
 *
 * Three separate reasons, and conflating them would hide a real bug: a shutdown
 * must not reconnect at all, an existing healthy socket makes a second attempt
 * a no-op, and a concurrent attempt would open a second socket whose close
 * handler fights the first one's circuit-breaker accounting.
 */
function shouldSkipConnect(state: ConnectGuardState): boolean {
  if (state.shuttingDown) return true;
  if (state.connected && state.hasSocket) {
    info('Already connected');
    return true;
  }
  if (state.isConnecting) {
    info('Connection already in progress, skipping');
    return true;
  }
  return false;
}

/**
 * Close the socket and wait for the close to land.
 *
 * A socket still CONNECTING cannot be closed before the handshake finishes, so
 * it is left to finish and then awaited: dropping the reference early would let
 * the caller start a new connection while this one was still open.
 */
async function closeSocket(socket: WebSocket, socketClosed: Promise<void>): Promise<void> {
  if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
    socket.close();
  }
  if (socket.readyState !== WebSocket.CLOSED) await socketClosed;
}

/**
 * WebSocket stream client with a reconnect circuit breaker.
 *
 * The event registry, outbound senders and circuit breaker are composed as
 * focused collaborators (`events`, `sender`, `circuit`); call sites use them
 * directly rather than going through delegating wrappers on this class. What
 * remains here is the socket lifecycle itself.
 */
export class DingTalkStreamClient {
  private config: DingTalkStreamConfig;
  private options: StreamClientOptions;
  private ws: WebSocket | null = null;
  private connected = false;
  private isConnecting = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private shuttingDown = false;
  private socketClosed: Promise<void> = Promise.resolve();
  private resolveSocketClosed: (() => void) | undefined;

  /** Subscriber registry and event emission. */
  readonly events: StreamEventEmitter;
  /** Outbound message operations. */
  readonly sender: StreamMessageSender;
  /** Reconnect failure policy. */
  private readonly circuit: StreamCircuitBreaker;

  constructor(config: DingTalkStreamConfig, options: StreamClientOptions = {}) {
    if (!config.clientId) {
      throw new Error('clientId is required');
    }
    if (!config.clientSecret) {
      throw new Error('clientSecret is required');
    }

    this.config = config;
    this.options = {
      maxReconnectAttempts: options.maxReconnectAttempts ?? 3,
    };
    this.events = createStreamEventEmitter();
    this.sender = createStreamMessageSender(config.robotCode);
    this.circuit = createStreamCircuitBreaker();
  }

  /**
   * Create client from environment variables
   */
  static fromEnv(
    factory: DingTalkStreamClientFactory = createDingTalkStreamClient
  ): DingTalkStreamClient {
    // Reuse the shared resolver so Stream and REST accept the same spellings.
    // Reading `DINGTALK_CLIENT_ID` directly here meant a deployment configured
    // with `DINGTALK_APP_KEY`/`_SECRET` could send messages fine (REST fell
    // back) while the Stream socket silently never connected — the bot looked
    // correctly configured yet never received a single reply.
    const { appKey: clientId, appSecret: clientSecret } = dingTalkCredentialsFromEnv();
    const robotCode: string | undefined = process.env['DINGTALK_ROBOT_CODE'];

    return factory({
      clientId,
      clientSecret,
      ...(robotCode != null ? { robotCode } : {}),
    });
  }

  /**
   * Connect to DingTalk Stream.
   *
   * Three guards, kept separate because conflating them hides a real bug: a
   * shutdown must not reconnect at all, an existing healthy socket makes a
   * second attempt a no-op, and a concurrent attempt would open a second socket
   * whose close handler fights the first one's circuit-breaker accounting.
   */
  async connect(): Promise<void> {
    if (
      shouldSkipConnect({
        shuttingDown: this.shuttingDown,
        connected: this.connected,
        hasSocket: this.ws !== null,
        isConnecting: this.isConnecting,
      })
    ) {
      return;
    }

    this.isConnecting = true;
    const token = await getConnectionToken(this.config);
    if (this.shuttingDown) return;
    const wsUrl = buildWebSocketUrl(token);

    info('Connecting to DingTalk Stream', { endpoint: token.endpoint });

    this.ws = new WebSocket(wsUrl);
    this.socketClosed = new Promise<void>((resolve) => {
      this.resolveSocketClosed = resolve;
    });

    this.ws.on('open', () => {
      this.onSocketOpen();
    });
    this.ws.on('message', (data: Buffer) => {
      this.handleMessage(data);
    });
    this.ws.on('error', (err: Error) => {
      error('WebSocket error', { error: err.message });
      this.events.emit('error', err);
    });
    this.ws.on('close', (code: number, reason: Buffer) => {
      this.onSocketClose(code, reason);
    });
  }

  /** A socket that opened: the connection is healthy and the backoff resets. */
  private onSocketOpen(): void {
    this.connected = true;
    this.isConnecting = false;
    this.reconnectAttempts = 0;
    this.circuit.reset();
    info('Connected to DingTalk Stream');
    this.events.emit('connected', {});
  }

  /**
   * A socket closed: release the waiter, then decide whether to reconnect.
   *
   * Every close increments `failureCount`, including a clean one, because the
   * circuit breaker is about how often the link drops, not why. That ordering
   * makes two of the transitions below mutually exclusive: a trip to OPEN returns
   * immediately, so a socket that just opened the circuit does not ALSO schedule a
   * reconnect -- that would defeat the breaker entirely.
   */
  private onSocketClose(code: number, reason: Buffer): void {
    this.resolveSocketClosed?.();
    this.resolveSocketClosed = undefined;
    this.connected = false;
    this.isConnecting = false;
    this.circuit.noteFailure();

    const reasonText = reason.toString();
    info('WebSocket connection closed', {
      code,
      reason: reasonText,
      failureCount: this.circuit.count,
    });
    this.events.emit('disconnected', { code, reason: reasonText });

    if (this.shuttingDown) return;
    if (this.circuit.tripIfNeeded()) return;

    const maxAttempts = this.options.maxReconnectAttempts ?? 3;
    if (this.reconnectAttempts < maxAttempts) this.reconnect();
  }

  /** Handle an inbound WebSocket frame: parse, dispatch and acknowledge. */
  private handleMessage(data: Buffer): void {
    if (this.shuttingDown) return;
    try {
      const message = parseMessage(data.toString());
      info('Received message', {
        topic: message.headers.topic,
        messageId: message.headers.messageId,
      });

      this.events.emit('message', message);
      sendAck(this.ws, message.headers.messageId);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      error('Failed to handle message', { error: errMsg });
      this.events.emit('error', err);
    }
  }

  /** Reconnect with linear backoff, subject to the circuit breaker. */
  reconnect(): void {
    if (this.shuttingDown) return;
    if (!this.circuit.prepareReconnect()) return;

    this.reconnectAttempts++;
    info('Reconnecting', { attempt: this.reconnectAttempts });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect().catch((err) => {
        const errMsg = err instanceof Error ? err.message : 'Unknown error';
        error('Reconnection failed', { error: errMsg });
      });
    }, 1000 * this.reconnectAttempts);
  }

  /** Disconnect and wait for the socket's close handler to land. */
  async disconnect(): Promise<void> {
    this.shuttingDown = true;
    this.events.setShuttingDown();
    this.isConnecting = false;
    this.events.clear('message');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (!this.ws) return;
    this.connected = false;
    this.reconnectAttempts = 0;

    const socket = this.ws;
    await closeSocket(socket, this.socketClosed);
    this.ws = null;
    info('Disconnected from DingTalk Stream');
  }

  /** Check if connected. */
  isConnected(): boolean {
    return this.connected;
  }

  /** Get current reconnect attempts. */
  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  /** Get max reconnect attempts. */
  getMaxReconnectAttempts(): number {
    return this.options.maxReconnectAttempts ?? 3;
  }
}
