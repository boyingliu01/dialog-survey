import { error } from '../../utils/logger.js';

/** Callback registered with a Stream client's event bus. */
export type EventHandler = (data: unknown) => void;

/**
 * Call one event handler, containing any error it throws.
 *
 * One bad subscriber must not stop the others or unwind the socket callback that
 * dispatched the event, so the throw is logged and swallowed here rather than
 * left to the caller.
 */
function invokeHandler(event: string, handler: EventHandler, data: unknown): void {
  try {
    handler(data);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    error('Event handler error', { event, error: errMsg });
  }
}

/**
 * The subscriber registry for a Stream client.
 *
 * Extracted from `DingTalkStreamClient` so the event-bus concern is testable on
 * its own and the connection class no longer carries the handler map. The bus
 * owns the shutdown flag that suppresses emissions after `disconnect()`.
 */
export class StreamEventEmitter {
  private readonly eventHandlers = new Map<string, EventHandler[]>();
  private shuttingDown = false;

  /** Suppress all further emissions (called once the client disconnects). */
  setShuttingDown(): void {
    this.shuttingDown = true;
  }

  /** Register a handler for `event`. */
  on(event: string, handler: EventHandler): void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, []);
    }
    const handlersForEvent = this.eventHandlers.get(event);
    if (handlersForEvent) {
      handlersForEvent.push(handler);
    }
  }

  /** Unregister a handler for `event`. */
  off(event: string, handler: EventHandler): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      const index = handlers.indexOf(handler);
      if (index > -1) {
        handlers.splice(index, 1);
      }
    }
  }

  /** Drop every handler for `event` (used to clear the message stream on close). */
  clear(event: string): void {
    this.eventHandlers.delete(event);
  }

  /** Emit `data` to every handler for `event`, containing handler errors. */
  emit(event: string, data: unknown): void {
    if (this.shuttingDown) return;
    for (const handler of this.eventHandlers.get(event) ?? []) {
      invokeHandler(event, handler, data);
    }
  }
}

/** Module-level factory, kept outside any class body. */
export function createStreamEventEmitter(): StreamEventEmitter {
  return new StreamEventEmitter();
}
