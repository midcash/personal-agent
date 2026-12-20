import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';
import type {Exchange, LocalEvent, Proposal} from '../src/core/console-contracts.ts';
import {ProposalCard, ExecutionSummary} from '../src/web/proposal.tsx';
import {ProfileSettings} from '../src/web/preferences.tsx';
import {blocks} from '../src/web/calendar.tsx';

const before: LocalEvent = {
  id: 'b0ec889a-9b13-41a8-870f-5ab1b72ea625', version: 3, title: '图书馆阅读', description: '旧书目',
  start: '2026-12-16T14:30:00+08:00', end: '2026-12-16T15:30:00+08:00',
  timeZone: 'Asia/Shanghai', source: 'user', locked: false,
  createdAt: '2026-12-15T09:00:00+08:00', updatedAt: '2026-12-15T09:00:00+08:00',
};
const plan: Proposal = {
  id: 'draft', version: 2, summary: '挪开阅读，准备面试', status: 'offered',
  changes: [
    {kind: 'update', title: '在家阅读', id: before.id, expectedVersion: 3, description: '新书目',
      start: '2026-12-17T18:00:00+08:00', end: '2026-12-17T19:00:00+08:00', before, conflict: false},
    {kind: 'create', title: '模拟面试', start: before.start, end: before.end, conflict: false, description: '复习 <script>'},
  ],
};
const mutate = async () => undefined;
function card(proposal: Proposal, latest = true, busy = false) {
  return renderToStaticMarkup(createElement(ProposalCard, {plan: proposal, latest, busy, focus: () => {}, mutate}));
}

describe('Console calendar proposals', () => {
  it('shows a complete before/after diff for a mixed batch and a single explicit confirmation', () => {
    const html = card(plan);
    for (const text of ['修改前', '图书馆阅读', '旧书目', '2026-12-16', '14:30', '15:30', '修改后',
      '在家阅读', '新书目', '2026-12-17', '18:00', '19:00', '新增', '模拟面试', '复习 &lt;script&gt;', '拒绝']) {
      expect(html).toContain(text);
    }
    expect(html.match(/确认安排/g)).toHaveLength(1);
    expect(html).toContain('data-proposal-id="draft"');
    expect(card({...plan, status:'invalid'})).toContain('data-proposal-id="draft"');
    expect(html).not.toContain('截止');
    expect(card(plan, true, true)).toMatch(/disabled=""[^>]*>确认安排/);
  });

  it('labels the deadline as applying to new events only in a mixed proposal', () => {
    const deadline = '2026-12-16T18:00:00+08:00';
    expect(card({...plan, deadline})).toContain('新增日程截止');
    const moveOnly = card({...plan, deadline, changes:[plan.changes[0]]});
    expect(moveOnly).toContain('截止 2026-12-16');
    expect(moveOnly).not.toContain('新增日程截止');
  });

  it('keeps omitted descriptions, marks an explicit removal and flags conflicts', () => {
    const [update] = plan.changes;
    expect(card({...plan, changes: [{...update, description: undefined}]}).match(/旧书目/g)).toHaveLength(2);
    const cleared = card({...plan, changes: [{...update, description: '', conflict: true}]});
    expect(cleared).toContain('清空备注');
    expect(cleared).toContain('冲突');
  });

  it('limits re-planning to the newest invalid proposal, never grants stale approvals', () => {
    for (const status of ['suspended', 'invalid', 'writing', 'unresolved', 'rejected', 'closed', 'failed', 'done'] as const) {
      expect(card({...plan, status})).not.toContain('确认安排');
    }
    const stale = {...plan, status: 'invalid' as const};
    expect(card(stale)).toContain('重新规划');
    expect(card(stale, false)).not.toContain('重新规划');
    expect(card(plan, false)).not.toContain('确认安排');
  });

  it('offers verification and manual closure for unknown outcomes without implying a retry', () => {
    const html = card({...plan, status: 'unresolved'});
    expect(html).toContain('核对日历');
    expect(html).toContain('手动结案');
    expect(html).not.toContain('重试');
  });

  it('retains approval in calendar-only mode, disabling only actions that require the model', () => {
    const controls = {latest: true, busy: false, modelError: '模型不可用', mutate, focus: () => {}};
    const html = renderToStaticMarkup(createElement(ProposalCard, {...controls, plan}));
    expect(html).toContain('确认安排');
    expect(html).not.toContain('disabled');
    const invalid = renderToStaticMarkup(createElement(ProposalCard, {...controls, plan: {...plan, status: 'invalid'}}));
    expect(invalid).toMatch(/disabled=""[^>]*>重新规划/);
  });

  it('renders only the tool calls recorded for this exchange', () => {
    const message: Exchange = {runId: 'run', user: '明天忙吗？', text: '两场会议',
      tools: ['get_time', 'list_events'], elapsedMs: 125, writes: 0, verified: 0, outcome: 'done'};
    const html = renderToStaticMarkup(createElement(ExecutionSummary, {message}));
    expect(html).toContain('get_time');
    expect(html).toContain('list_events');
    expect(html).not.toContain('submit_calendar_proposal');
    expect(html).not.toContain('已写入');
  });
});

describe('Console proposal calendar overlays', () => {
  it('previews all changes without displacing the live event or making previews editable', () => {
    const previews = blocks([before], plan);
    expect(previews.map(b => b.color)).toEqual(['grey','green','green']);
    expect(previews[0].event).toEqual(before);
    expect(previews.slice(1).every(b => !b.event)).toBe(true);
    expect(blocks([before], {...plan, status:'invalid'})).toHaveLength(1);
    expect(blocks([before], {...plan, status:'suspended'})).toHaveLength(1);
  });

  it('shows unresolved writes once, without attributing a user-created lookalike to the agent', () => {
    const [update, create] = plan.changes;
    const moved = {...before, version:4, start:update.start, end:update.end, title:update.title, description:update.description};
    const created = {...before, id:'different', title:create.title, description:create.description};
    const pending = {...plan, status:'unresolved' as const};
    const result = blocks([moved, created], pending);
    expect(result.map(b => b.color)).toEqual(['yellow', 'grey', 'yellow']);
    expect(blocks([moved, {...created, source:'agent'}], pending).map(b => b.color)).toEqual(['yellow','yellow']);
  });
});

describe('Console profile settings', () => {
  it('starts with empty soft preferences and no imposed schedule', () => {
    const html = renderToStaticMarkup(createElement(ProfileSettings, {soft: [], busy: false, mutate}));
    expect(html).toContain('软偏好');
    expect(html).not.toContain('每日上限');
    expect(html).not.toContain('勿扰');
  });

  it('preserves explicit time limits as read-only when editing soft preferences', () => {
    const preferences = {
      timeZone: 'Asia/Shanghai', deepWorkWindows: [{start:'08:45',end:'11:10'}], lightWindows: [],
      quietHours: {start:'22:10',end:'06:00'}, dailyCapMinutes: 180, slotMinMinutes: 20, slotMaxMinutes: 60, bufferMinutes: 10,
    };
    const render = (timeZone: string) => renderToStaticMarkup(createElement(ProfileSettings, {
      soft: ['早上更专注'], preferences: {...preferences, timeZone}, busy: false, mutate,
    }));
    const html = render(preferences.timeZone);
    for (const text of ['早上更专注', '08:45', '22:10', '180', '只读', 'Asia/Shanghai']) expect(html).toContain(text);
    expect(html).not.toContain('<input');
    const fixed = render('Etc/GMT-8');
    expect(fixed).toContain('UTC+8');
    expect(fixed).not.toContain('Etc/GMT-8');
  });
});
