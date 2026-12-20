import type {UiSnapshot} from './ui-properties.ts';
import type {SessionState} from '../src/core/console-contracts.ts';

export type Action = {
  op: 'click' | 'type' | 'select' | 'probe' | 'escape';
  target: string;
  index?: number;
  value?: string;
  hits?: number;
  rapid?: boolean;
};
export type View = {snapshot: UiSnapshot; choices: Action[]; missing?: string};

declare global {
  interface Window {
    __testConsole: {
      pending: number;
      error: string | null;
      messages: number;
      approvals: number;
      edits: number;
      armed: boolean;
    };
  }
}

// These functions run inside the isolated browser page. Keep them free of closure dependencies.
export function observeUi() {
  const state = (window.__testConsole = {
    pending: 0,
    error: null,
    messages: 0,
    approvals: 0,
    edits: 0,
    armed: false,
  } as Window['__testConsole']);
  const fail = (code: string) => {
    state.error ??= code;
  };
  addEventListener('error', e => fail('page-error: ' + e.message));
  addEventListener('unhandledrejection', e => fail('rejection: ' + String(e.reason)));
  const original = console.error;
  console.error = (...args) => {
    fail('console: ' + String(args[0]).slice(0, 150));
    original(...args);
  };
  const request = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const path = String(args[0]);
    if (path.endsWith('/messages')) state.messages++;
    if (path.endsWith('/actions')) state.approvals++;
    state.pending++;
    try {
      const response = await request(...args);
      if (response.status >= 500) fail('http-' + response.status);
      if (path.includes('/calendar/events') && args[1]?.body) {
        state.edits++;
        const body = JSON.parse(String(args[1].body));
        if (response.ok && body.title !== undefined) {
          const data = (await response.clone().json()) as SessionState;
          const target = args[1].method === 'PATCH' ? path.split('/').at(-1) : undefined;
          const match = data.calendar.events.some(
            e =>
              (!target || e.id === target) &&
              e.title === body.title &&
              e.description === (body.description ?? undefined) &&
              Date.parse(e.start) === Date.parse(body.start) &&
              Date.parse(e.end) === Date.parse(body.end),
          );
          if (!match) fail('event-roundtrip');
        }
      }
      return response;
    } catch (error) {
      fail('network');
      throw error;
    } finally {
      state.pending--;
    }
  };
  new MutationObserver(() => {
    if (document.querySelector('#work, #settings')) state.armed = true;
    if (!state.armed) return;
    if (!document.querySelector('#work, #settings')) fail('blank');
    if (document.querySelectorAll('dialog[open],[role=dialog]').length > 1) fail('modal');
    if (document.querySelectorAll('.proposal footer .primary').length > 1) fail('approval');
    for (const [selector, attribute, code] of [
      ['[data-run-id]', 'data-run-id', 'run'],
      ['.proposal,.history', 'data-proposal-id', 'card'],
    ]) {
      const ids = Array.from(document.querySelectorAll(selector), n => n.getAttribute(attribute)).filter(Boolean);
      if (ids.length !== new Set(ids).size) fail(code);
    }
  }).observe(document, {subtree: true, childList: true, attributes: true, attributeFilter: ['open']});
}

export async function exercise(batch: Action[]): Promise<View> {
  const monitor = window.__testConsole;
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const visible = (el: HTMLElement) => el.getClientRects().length > 0 && el.checkVisibility({visibilityProperty: true});
  const list = () => {
    const dialog = document.querySelector('dialog[open]');
    const root = dialog ?? document.querySelector('.clock-menu:has(.flyout)') ?? document;
    const nodes = root.querySelectorAll<HTMLElement>('button,summary,input,textarea,select');
    const found: {element: HTMLElement; action: Action}[] = [];
    const indexes = new Map<string, number>();
    for (const element of nodes) {
      if (!visible(element) || element.matches(':disabled')) continue;
      const target =
        element.getAttribute('aria-label') ||
        element.getAttribute('name') ||
        (element.matches('.session')
          ? '会话'
          : element.matches('.event')
            ? '日历块'
            : element.matches('summary')
              ? '展开详情'
              : element.innerText.trim());
      // No native confirm dialogs or deliberate provider faults in the liveness run.
      if (
        !target ||
        [
          '重置当前环境',
          '手动结案',
          '单次故障',
          '模型',
          '新会话默认模型',
          '同 ID 重投',
          '重复确认',
          '旧提案测试',
        ].includes(target)
      )
        continue;
      const op = element.matches('input,textarea') ? 'type' : element.matches('select') ? 'select' : 'click';
      const key = op + ':' + target;
      const index = indexes.get(key) ?? 0;
      indexes.set(key, index + 1);
      found.push({element, action: {op, target, index} as Action});
    }
    return found;
  };
  function fill(el: HTMLElement, value: string) {
    const proto =
      el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : el instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true}));
  }
  const before = {...monitor};
  const start = performance.now();
  let expectToday = false,
    missing: string | undefined,
    probe = false;
  const oldRuns = document.querySelectorAll('[data-run-id]').length;
  for (const action of batch) {
    if (action.op === 'escape') {
      const modal = document.querySelector<HTMLDialogElement>('dialog[open]');
      if (modal) modal.requestClose();
      else window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
      continue;
    }
    const target = list().find(
      ({action: a}) =>
        a.target === action.target && a.index === (action.index ?? 0) && (a.op === action.op || action.op === 'probe'),
    );
    if (!target) {
      missing = action.target;
      break;
    }
    const el = target.element;
    if (action.op === 'probe') {
      probe = true;
      fill(el, '明天忙吗？');
      await frame();
      const send = document.querySelector<HTMLButtonElement>('button.send');
      if (!send || send.disabled) {
        monitor.error ??= 'agent-input';
        break;
      }
      for (let i = 0; i < 3; i++) send.click();
    } else if (action.op === 'click') {
      el.scrollIntoView({block: 'nearest'});
      for (let i = 0; i < (action.hits ?? 1); i++) el.click();
      expectToday = action.target === '今天';
    } else fill(el, action.value ?? '');
  }
  // Let React commit and let any resulting effects issue their HTTP work.
  let consecutive = 0;
  while (consecutive < 2 && performance.now() - start < 6500 && !monitor.error) {
    await frame();
    consecutive = monitor.pending || document.querySelector('.composer textarea:disabled') ? 0 : consecutive + 1;
  }
  if (
    monitor.edits - before.edits > 1 ||
    monitor.approvals - before.approvals > 1 ||
    monitor.messages - before.messages > 1
  )
    monitor.error ??= 'duplicate-submit';
  const work = document.querySelector<HTMLElement>('#work');
  const runs = Array.from(document.querySelectorAll<HTMLElement>('[data-run-id]'), e => e.dataset.runId!);
  if (probe && !missing && !monitor.error) {
    const state = (await (await fetch('/api/console/sessions/' + work?.dataset.sessionId)).json()) as SessionState;
    const answer = state.messages.at(-1);
    if (
      monitor.messages - before.messages !== 1 ||
      runs.length !== oldRuns + 1 ||
      !answer ||
      runs.at(-1) !== answer.runId ||
      answer.outcome === 'error' ||
      !answer.text.trim() ||
      !answer.tools?.includes('list_events') ||
      answer.writes !== 0
    )
      monitor.error = 'agent-reply';
  }
  const ready =
    !!document.querySelector('#settings nav, #work .composer textarea') &&
    !!document.getElementById('app')?.innerText.trim();
  const cards = Array.from(
    document.querySelectorAll<HTMLElement>('#log .proposal,#log .history'),
    el => el.dataset.proposalId ?? el.querySelector('h3 .badge, summary')?.textContent ?? '',
  );
  return {
    snapshot: {
      ready,
      dialogs: document.querySelectorAll('dialog[open],[role=dialog]').length,
      runs,
      cards,
      approvals: document.querySelectorAll('.proposal footer .primary').length,
      today: !expectToday || !!document.querySelector('#calendar .day.now'),
      busy: consecutive < 2,
      error: monitor.error,
    },
    choices: list().map(t => t.action),
    missing,
  };
}
