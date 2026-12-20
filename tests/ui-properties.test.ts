import {expect, test} from 'vitest';
import {explore} from '../scripts/ui-explorer.ts';
import {issue, minimize, randomSource, type UiSnapshot} from '../scripts/ui-properties.ts';

const valid: UiSnapshot = {
  ready: true,
  dialogs: 1,
  runs: ['first', 'second'],
  cards: ['v1', 'v2'],
  approvals: 1,
  today: true,
  busy: false,
  error: null,
};

test('UI properties allow different historical cards and distinguish blank, duplicate, stale and error states', () => {
  expect(issue(valid)).toBeUndefined();
  for (const [key, patch] of Object.entries({
    blank: {ready: false},
    modal: {dialogs: 2},
    run: {runs: ['id', 'id']},
    card: {cards: ['v2', 'v2']},
    approval: {approvals: 2},
    today: {today: false},
    busy: {busy: true},
  }))
    expect(issue({...valid, ...patch})).toBe(key);
  expect(issue({...valid, error: 'page-error'})).toBe('page-error');
});

test('reduction isolates an ordered three-action failure from hundreds of unrelated actions and confirms minimality', async () => {
  const trace = Array.from({length: 360}, (_, i) => i);
  const trigger = [17, 127, 331];
  const replay = async (steps: number[]) =>
    trigger.every(i => steps.includes(i)) ? 'same-card' : steps.includes(88) ? 'different-crash' : undefined;
  const reduced = await minimize(trace, 'same-card', replay);
  expect(reduced.steps).toEqual(trigger);
  expect(reduced.minimal).toBe(true);
  expect(reduced.reproduced).toBe(true);
  expect(trace).toHaveLength(360);
});

test('unreproducible failures and exhausted shrink budgets are never labeled minimal', async () => {
  const trace = [1, 2, 3, 4, 5];
  const flaky = await minimize(trace, 'modal', async () => undefined);
  expect(flaky).toMatchObject({steps: trace, minimal: false, reproduced: false});
  const capped = await minimize(trace, 'modal', async () => 'modal', 1);
  expect(capped.minimal).toBe(false);
  expect(capped.attempts).toBe(1);
});

test('random actions exercise valid simulated dates through the visible clock label', async () => {
  const {trace} = await explore({
    async cdp() { return {identifier: 'observer'}; },
    async goto() {},
    async snapshot() { return ''; },
    async waitForFunction() {},
    async evaluate() {
      return {snapshot: valid, choices: [{op: 'type', target: '模拟时间 UTC+8'}]};
    },
  }, {seed: 42, steps: 20, url: 'http://localhost'});
  const values = trace.filter(a => a.op === 'type').map(a => a.value);
  expect(values).toContain('2026-12-15T11:00');
  expect(values).toContain('2027-01-01T00:00');
});

test('seed determines the generated choices', () => {
  const draw = (seed: number) => {
    const next = randomSource(seed);
    return Array.from({length: 32}, () => next(50));
  };
  expect(draw(91)).toEqual(draw(91));
  expect(draw(91)).not.toEqual(draw(92));
  expect(draw(0).every(i => i >= 0 && i < 50)).toBe(true);
});
