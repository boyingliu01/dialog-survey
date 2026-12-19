import { debug, info } from '../../utils/logger.js';

type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

const CIRCUIT_COOLDOWN_MS = 30000;
const FAILURE_THRESHOLD = 3;

/**
 * Reconnection circuit breaker for the Stream socket.
 *
 * Extracted from `DingTalkStreamClient` so the failure policy — trip after a
 * threshold, refuse probes inside the cooldown, allow one half-open probe — is
 * testable without constructing a real client or socket. Every transition is
 * kept exactly as it was in the connection class; only the state moved here.
 */
export class StreamCircuitBreaker {
  private circuitState: CircuitState = 'CLOSED';
  private circuitOpenedAt: number | null = null;
  private failureCount = 0;

  /** Count one socket close, including a clean one. */
  noteFailure(): void {
    this.failureCount++;
  }

  /** Current failure count, for the close log line. */
  get count(): number {
    return this.failureCount;
  }

  /** Current circuit state, for the lifecycle tests. */
  get state(): CircuitState {
    return this.circuitState;
  }

  /** When the circuit last opened, or undefined while it never has. */
  get openedAt(): number | undefined {
    return this.circuitOpenedAt ?? undefined;
  }

  /**
   * Open the circuit if the failure policy says so; returns whether it did.
   *
   * Two independent triggers. A CLOSED circuit trips once `failureCount` reaches
   * the threshold. A HALF_OPEN probe that fails trips immediately — it exists to
   * test the water, so one failure is the answer, and the cooldown restarts.
   */
  tripIfNeeded(): boolean {
    if (this.circuitState === 'CLOSED' && this.failureCount >= FAILURE_THRESHOLD) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
      info('Circuit breaker OPEN', { cooldownMs: CIRCUIT_COOLDOWN_MS });
      return true;
    }
    if (this.circuitState === 'HALF_OPEN') {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
      return true;
    }
    return false;
  }

  /**
   * Decide whether a reconnect may proceed.
   *
   * Returns false while an OPEN circuit is still cooling down; otherwise moves a
   * cooled-down OPEN circuit to HALF_OPEN and clears the failure count for the
   * single probe that is about to run.
   */
  prepareReconnect(): boolean {
    if (this.circuitState === 'OPEN' && this.circuitOpenedAt) {
      const elapsed = Date.now() - this.circuitOpenedAt;
      if (elapsed < CIRCUIT_COOLDOWN_MS) {
        debug('Circuit open, skipping reconnect', { remainingMs: CIRCUIT_COOLDOWN_MS - elapsed });
        return false;
      }
      this.circuitState = 'HALF_OPEN';
      this.failureCount = 0;
    }
    return true;
  }

  /** A socket that opened: reset the failure counter. */
  reset(): void {
    this.failureCount = 0;
  }
}

/** Module-level factory, kept outside any class body. */
export function createStreamCircuitBreaker(): StreamCircuitBreaker {
  return new StreamCircuitBreaker();
}
