export type UiSnapshot = {
  ready: boolean;
  dialogs: number;
  runs: string[];
  cards: string[];
  approvals: number;
  today: boolean;
  busy: boolean;
  error: string | null;
};

export function issue(s: UiSnapshot): string | undefined {
  if (s.error) return s.error;
  if (!s.ready) return 'blank';
  if (s.dialogs > 1) return 'modal';
  if (new Set(s.runs).size !== s.runs.length) return 'run';
  if (new Set(s.cards).size !== s.cards.length) return 'card';
  if (s.approvals > 1) return 'approval';
  if (s.busy) return 'busy';
  if (!s.today) return 'today';
}

export function randomSource(seed: number) {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * bound);
  };
}

// Preserve the original failure signature, never a missing target or a different crash.
// Delta debugging gives a 1-minimal trace: no single remaining action can be deleted.
export async function minimize<T>(
  trace: T[],
  failure: string,
  replay: (steps: T[]) => Promise<string | undefined>,
  budget = 96,
) {
  let steps = trace.slice(),
    attempts = 0;
  const matches = async (candidate: T[]) => {
    attempts++;
    return (await replay(candidate)) === failure;
  };
  const result = (reproduced: boolean, minimal = false) => ({steps, attempts, reproduced, minimal});
  if (budget < 1 || !(await matches(steps))) return result(false);
  // Local races frequently depend only on the last few actions.
  for (const size of [1, 2, 3, 4, 5]) {
    if (steps.length <= size || attempts >= budget) break;
    const tail = steps.slice(-size);
    if (await matches(tail)) {
      steps = tail;
      break;
    }
  }
  let parts = 2;
  while (steps.length && attempts < budget) {
    const chunk = Math.ceil(steps.length / parts);
    let changed = false;
    for (let start = 0; start < steps.length; start += chunk) {
      if (attempts >= budget) return result(true);
      const candidate = steps.slice(0, start).concat(steps.slice(start + chunk));
      if (await matches(candidate)) {
        steps = candidate;
        parts = Math.max(2, parts - 1);
        changed = true;
        break;
      }
    }
    if (changed) continue;
    if (chunk === 1) break;
    parts = Math.min(steps.length, parts * 2);
  }
  if (attempts >= budget) return result(true);
  const stable = await matches(steps);
  return result(stable, stable);
}
