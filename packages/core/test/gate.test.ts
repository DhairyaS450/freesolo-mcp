import { describe, expect, it } from 'vitest';
import { createStartGate, MAX_REMEMBERED_QUOTES } from '../src/guardrails/gate.js';

const NOW = 1_800_000_000_000;
const TEN_MINUTES = 600_000;

describe('StartGate.claim', () => {
  it('accepts a quote once and refuses it after that', () => {
    const gate = createStartGate();
    expect(gate.claim('quote-a', NOW + TEN_MINUTES, NOW)).toBe(true);
    expect(gate.claim('quote-a', NOW + TEN_MINUTES, NOW)).toBe(false);
    expect(gate.claim('quote-a', NOW + TEN_MINUTES, NOW + 9 * 60_000)).toBe(false);
    expect(gate.size).toBe(1);
  });

  it('keeps quotes apart by id', () => {
    const gate = createStartGate();
    expect(gate.claim('quote-a', NOW + TEN_MINUTES, NOW)).toBe(true);
    expect(gate.claim('quote-b', NOW + TEN_MINUTES, NOW)).toBe(true);
    expect(gate.size).toBe(2);
  });

  it('does not share memory between two gates', () => {
    const one = createStartGate();
    const two = createStartGate();
    expect(one.claim('quote-a', NOW + TEN_MINUTES, NOW)).toBe(true);
    expect(two.claim('quote-a', NOW + TEN_MINUTES, NOW)).toBe(true);
  });

  it('still refuses a used quote just after its expiry, when a clock may be off', () => {
    const gate = createStartGate();
    const expires = NOW + TEN_MINUTES;
    expect(gate.claim('quote-a', expires, NOW)).toBe(true);
    expect(gate.claim('quote-a', expires, expires + 30_000)).toBe(false);
  });

  it('forgets quotes well after their expiry, so memory does not grow', () => {
    const gate = createStartGate();
    for (let i = 0; i < 100; i++) gate.claim(`old-${i}`, NOW + TEN_MINUTES, NOW);
    expect(gate.size).toBe(100);
    const later = NOW + TEN_MINUTES + 61_000;
    expect(gate.claim('new', later + TEN_MINUTES, later)).toBe(true);
    expect(gate.size).toBe(1);
  });

  it('refuses a used quote again after a sweep, when the clock jumped forward and then back', () => {
    const gate = createStartGate();
    const expires = NOW + TEN_MINUTES;
    expect(gate.claim('quote-a', expires, NOW + 1000)).toBe(true);
    // The clock jumps forward eleven minutes and another claim sweeps quote-a away.
    const ahead = NOW + 700_000;
    expect(gate.claim('quote-b', ahead + TEN_MINUTES, ahead)).toBe(true);
    expect(gate.size).toBe(1);
    // The clock is set back into the lifetime of quote-a, so its token verifies again.
    const back = NOW + 100_000;
    expect(gate.claim('quote-a', expires, back)).toBe(false);
    // Any quote that expires no later than a forgotten one is refused, even with a new id.
    expect(gate.claim('quote-c', expires, back)).toBe(false);
    expect(gate.claim('quote-d', expires - 1, back)).toBe(false);
    // A quote that expires after every forgotten one is still accepted, once.
    expect(gate.claim('quote-e', back + TEN_MINUTES, back)).toBe(true);
    expect(gate.claim('quote-e', back + TEN_MINUTES, back)).toBe(false);
  });

  it('refuses new quotes when it is full, instead of letting an untracked start through', () => {
    const gate = createStartGate();
    for (let i = 0; i < MAX_REMEMBERED_QUOTES; i++) {
      gate.claim(`q-${i}`, NOW + TEN_MINUTES, NOW);
    }
    expect(gate.size).toBe(MAX_REMEMBERED_QUOTES);
    expect(gate.claim('one-more', NOW + TEN_MINUTES, NOW)).toBe(false);
    // Once the old quotes have expired there is room again.
    const later = NOW + TEN_MINUTES + 61_000;
    expect(gate.claim('one-more', later + TEN_MINUTES, later)).toBe(true);
    expect(gate.size).toBe(1);
  });
});

describe('StartGate.exclusive', () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

  it('runs calls with the same scope one after another, in the order they were made', async () => {
    const gate = createStartGate();
    const events: string[] = [];
    const run = (name: string) =>
      gate.exclusive('key-1', async () => {
        events.push(`${name} in`);
        await tick();
        events.push(`${name} out`);
        return name;
      });
    const results = await Promise.all([run('a'), run('b'), run('c')]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(events).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
  });

  it('lets different scopes run at the same time', async () => {
    const gate = createStartGate();
    const events: string[] = [];
    const run = (scope: string) =>
      gate.exclusive(scope, async () => {
        events.push(`${scope} in`);
        await tick();
        events.push(`${scope} out`);
      });
    await Promise.all([run('key-1'), run('key-2')]);
    expect(events.slice(0, 2).sort()).toEqual(['key-1 in', 'key-2 in']);
  });

  it('goes on after a task that throws', async () => {
    const gate = createStartGate();
    const failed = gate.exclusive('key-1', async () => {
      await tick();
      throw new Error('first failed');
    });
    const second = gate.exclusive('key-1', async () => 'second ran');
    await expect(failed).rejects.toThrow('first failed');
    await expect(second).resolves.toBe('second ran');
  });

  it('hands back what the task returns', async () => {
    const gate = createStartGate();
    await expect(gate.exclusive('key-1', async () => 42)).resolves.toBe(42);
  });
});
