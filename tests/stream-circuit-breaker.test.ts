import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamCircuitBreaker } from '../src/integrations/dingtalk/stream-circuit-breaker.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

describe('StreamCircuitBreaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens after the failure threshold and refuses probes during cooldown', () => {
    const circuit = new StreamCircuitBreaker();
    for (let i = 0; i < 2; i++) {
      circuit.noteFailure();
      expect(circuit.tripIfNeeded()).toBe(false);
    }
    circuit.noteFailure();
    expect(circuit.tripIfNeeded()).toBe(true);
    expect(circuit.state).toBe('OPEN');
    expect(circuit.openedAt).toBeTypeOf('number');
    expect(circuit.prepareReconnect()).toBe(false);
    expect(circuit.state).toBe('OPEN');
  });

  it('allows a half-open probe after cooldown and reopens on the next failure', () => {
    const circuit = new StreamCircuitBreaker();
    circuit.noteFailure();
    circuit.noteFailure();
    circuit.noteFailure();
    circuit.tripIfNeeded();
    const openedAt = circuit.openedAt;
    if (openedAt === undefined) throw new Error('circuit never opened');

    vi.setSystemTime(openedAt + 30_000 + 1);
    expect(circuit.prepareReconnect()).toBe(true);
    expect(circuit.state).toBe('HALF_OPEN');
    expect(circuit.count).toBe(0);

    circuit.noteFailure();
    expect(circuit.tripIfNeeded()).toBe(true);
    expect(circuit.state).toBe('OPEN');
  });

  it('reset clears the failure count without changing a closed circuit', () => {
    const circuit = new StreamCircuitBreaker();
    circuit.noteFailure();
    circuit.noteFailure();
    circuit.reset();
    expect(circuit.count).toBe(0);
    expect(circuit.tripIfNeeded()).toBe(false);
    expect(circuit.state).toBe('CLOSED');
  });
});
