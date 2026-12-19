import { describe, expect, it, vi } from 'vitest';
import { StreamEventEmitter } from '../src/integrations/dingtalk/stream-event-emitter.js';

vi.mock('../src/utils/logger.js', () => ({
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

describe('StreamEventEmitter', () => {
  it('delivers events to every registered handler', () => {
    const emitter = new StreamEventEmitter();
    const first = vi.fn();
    const second = vi.fn();
    emitter.on('message', first);
    emitter.on('message', second);

    emitter.emit('message', { id: 1 });

    expect(first).toHaveBeenCalledWith({ id: 1 });
    expect(second).toHaveBeenCalledWith({ id: 1 });
  });

  it('off removes only the named handler', () => {
    const emitter = new StreamEventEmitter();
    const removed = vi.fn();
    const kept = vi.fn();
    emitter.on('message', removed);
    emitter.on('message', kept);

    emitter.off('message', removed);
    emitter.emit('message', 'payload');

    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledWith('payload');
  });

  it('contains a throwing handler so later handlers still run', () => {
    const emitter = new StreamEventEmitter();
    const good = vi.fn();
    emitter.on('message', () => {
      throw new Error('bad subscriber');
    });
    emitter.on('message', good);

    expect(() => emitter.emit('message', 'payload')).not.toThrow();
    expect(good).toHaveBeenCalledWith('payload');
  });

  it('suppresses emissions after shutdown and clears named handlers', () => {
    const emitter = new StreamEventEmitter();
    const handler = vi.fn();
    emitter.on('message', handler);

    emitter.setShuttingDown();
    emitter.emit('message', 'first');
    expect(handler).not.toHaveBeenCalled();

    const other = new StreamEventEmitter();
    other.on('message', handler);
    other.clear('message');
    other.emit('message', 'second');
    expect(handler).not.toHaveBeenCalled();
  });
});
