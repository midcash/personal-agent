import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type RefObject} from 'react';
import {ChevronLeft, ChevronRight, Lock, LockOpen, Pencil, Plus, RotateCcw, Trash2, X} from 'lucide-react';
import type {LocalEvent, Proposal, SessionState} from '../core/console-contracts.ts';
import {request, dateOf, hm, short, weekday, type Mutate} from './api.ts';

const labels = {blue: 'Agent 排期', green: '待确认', grey: '个人日程', red: '冲突', yellow: '未决'};
type Color = keyof typeof labels;
type Block = {
  id: string;
  title: string;
  start: string;
  end: string;
  color: Color;
  event?: LocalEvent;
};
export type Focus = {start: string; title?: string; eventId?: string};
export type PaneProps = {state: SessionState; mutate: Mutate; busy: boolean; focus: Focus | null};
const minutes = (iso: string) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));

export function blocks(events: LocalEvent[], plan?: Proposal): Block[] {
  const items: Block[] = events.map(event => ({
    id: event.id,
    title: event.title,
    start: event.start,
    end: event.end,
    color: event.source === 'user' ? 'grey' : 'blue',
    event,
  }));
  if (!plan || (plan.status !== 'offered' && plan.status !== 'unresolved')) return items;
  plan.changes.forEach((change, index) => {
    const {title, start, end} = change;
    if (plan.status === 'unresolved') {
      // A lost receipt can leave a visible event. Mark the possible match as pending, never verified.
      const match = items.find(({event}) => event && event.title === title && event.start === start && event.end === end &&
        (change.kind === 'update'
          ? event.id === change.id && event.version === change.expectedVersion + 1
          : event.source === 'agent' && (!change.eventId || event.id === change.eventId)));
      if (match) {
        match.color = 'yellow';
        return;
      }
    }
    items.push({
      id: plan.id + '-' + index,
      title, start, end,
      color: plan.status === 'unresolved' ? 'yellow' : change.conflict ? 'red' : 'green',
    });
  });
  return items;
}

// Partition overlaps per day, including overlapping manual events and proposals.
function layout(items: Block[]) {
  const groups: Block[][] = [];
  let until = '';
  for (const e of items.sort((a, b) => a.start.localeCompare(b.start))) {
    if (e.start >= until) groups.push([]);
    groups.at(-1)!.push(e);
    if (e.end > until) until = e.end;
  }
  return groups.flatMap(group => {
    const lanes: string[] = [];
    return group
      .map(e => {
        let column = lanes.findIndex(end => end <= e.start);
        if (column < 0) column = lanes.length;
        lanes[column] = e.end;
        return {e, column};
      })
      .map(cell => ({...cell, width: 100 / lanes.length}));
  });
}

type EditorDraft =
  | {kind: 'create'; date: string; start: string; end: string}
  | {kind: 'edit'; event: LocalEvent};
type CalendarModal = EditorDraft | {kind: 'deleted'};

function EventDialog({
  draft,
  busy,
  mutate,
  close,
}: Pick<PaneProps, 'mutate' | 'busy'> & {
  draft: EditorDraft;
  close: (result?: {date?: string; overlaps?: number}) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(draft.kind === 'edit' ? draft.event.locked : true);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);

  const initialDate = draft.kind === 'edit' ? dateOf(draft.event.start) : draft.date;
  const initialStart = draft.kind === 'edit' ? hm(draft.event.start) : draft.start;
  const initialEnd = draft.kind === 'edit' ? hm(draft.event.end) : draft.end;

  async function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const fields = new FormData(ev.currentTarget);
    const title = String(fields.get('title') ?? '').trim();
    const date = String(fields.get('day') ?? '');
    const description = String(fields.get('description') ?? '').trim();
    const stamp = (field: string) => date + 'T' + String(fields.get(field) ?? '') + ':00+08:00';
    if (!title) return setError('请填写日程名称');
    if (stamp('start') >= stamp('end')) return setError('结束时间必须晚于开始时间');

    const result =
      draft.kind === 'create'
        ? await mutate('/calendar/events', {
            title,
            start: stamp('start'),
            end: stamp('end'),
            description: description || undefined,
            locked,
          })
        : await mutate(
            '/calendar/events/' + draft.event.id,
            {
              title,
              start: stamp('start'),
              end: stamp('end'),
              description: description || null,
              locked,
              expectedVersion: draft.event.version,
            },
            'PATCH',
          );
    if (result) close({date, overlaps: result.overlaps?.length ?? 0});
    else setError('保存失败，请检查输入或刷新后重试');
  }

  return (
    <dialog ref={ref} onCancel={() => close()}>
      <form onSubmit={submit}>
        <header className="row between">
          <h2>{draft.kind === 'edit' ? '编辑日程' : '新建日程'}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={() => close()}>
            <X />
          </button>
        </header>
        <label>
          日程名称
          <input
            className="field"
            name="title"
            required
            maxLength={120}
            defaultValue={draft.kind === 'edit' ? draft.event.title : '临时会议'}
          />
        </label>
        <label>
          日期
          <input type="date" name="day" required defaultValue={initialDate} />
        </label>
        <div className="row wrap">
          <label>
            开始
            <input type="time" required name="start" defaultValue={initialStart} />
          </label>
          <label>
            结束
            <input type="time" required name="end" defaultValue={initialEnd} />
          </label>
        </div>
        <label>
          备注（可选）
          <textarea
            className="field"
            name="description"
            rows={2}
            maxLength={1000}
            defaultValue={draft.kind === 'edit' ? (draft.event.description ?? '') : ''}
          />
        </label>
        <div className="row between lock-row">
          <div>
            <strong>锁定此日程</strong>
            <p className="note">锁定后 Agent 只能读取，无权移动或修改。</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={locked}
            aria-label="锁定此日程"
            className="switch"
            onClick={() => setLocked(v => !v)}
          />
        </div>
        <p role="alert" className="warn">
          {error}
        </p>
        <footer>
          <button type="button" className="action outline" onClick={() => close()}>
            取消
          </button>
          <button disabled={busy} className="action primary">
            {draft.kind === 'edit' ? '保存修改' : '添加日程'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function DeletedDialog({
  deleted,
  busy,
  onRestore,
  close,
}: {
  deleted: LocalEvent[];
  busy: boolean;
  onRestore: (event: LocalEvent) => void;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog ref={ref} onCancel={close}>
      <header className="row between">
        <h2>已删除日程（{deleted.length}）</h2>
        <button type="button" className="icon" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </header>
      <div className="deleted-list">
        {deleted.length === 0 ? (
          <p className="note">暂无已删除的日程。</p>
        ) : (
          deleted.map(ev => (
            <div key={ev.id} className="row between deleted-item">
              <div className="cut">
                <strong className="cut">{ev.title}</strong>
                <small>
                  {short(ev.start)} {hm(ev.start)} – {hm(ev.end)} · {ev.source === 'user' ? '个人' : 'Agent'}
                </small>
              </div>
              <button type="button" disabled={busy} className="outline" onClick={() => onRestore(ev)}>
                <RotateCcw size={13} />
                恢复
              </button>
            </div>
          ))
        )}
      </div>
      <footer>
        <button type="button" className="action outline" onClick={close}>
          关闭
        </button>
      </footer>
    </dialog>
  );
}

// The server computes the visible dates. Only the newest request may update the view.
function fetchDays(
  ticket: RefObject<number>,
  anchor: string,
  count: number,
  offset: number,
  show: (days: string[]) => void,
  fail: () => void,
) {
  const token = ++ticket.current;
  request<string[]>('/days?anchor=' + anchor + '&count=' + count + '&offset=' + offset).then(
    days => {
      if (token === ticket.current) show(days);
    },
    () => {
      if (token === ticket.current) fail();
    },
  );
}

export function Calendar({state, mutate, busy, focus}: PaneProps) {
  const today = dateOf(state.now);
  const [anchor, setAnchor] = useState(today);
  const [week, setWeek] = useState<string[]>([]);
  const [view, setView] = useState(() => [3, 7].find(v => String(v) === localStorage.getItem('calendarDays')) ?? 0);
  const [selected, select] = useState('');
  const [modal, setModal] = useState<CalendarModal | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const hours = useRef<HTMLDivElement>(null);
  const [unit, setUnit] = useState(60);
  const [auto, setAuto] = useState(7);
  const count = view || auto;
  const items = blocks(state.calendar.events, state.plans.at(-1));
  const active = items.find(e => e.id === selected);
  const ticket = useRef(0);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const {width, height} = entry.contentRect;
      if (!width) return;
      setAuto(width >= 515 ? 7 : 3);
      setUnit(Math.max(52, Math.floor(height / 10.5)));
    });
    observer.observe(hours.current!);
    return () => observer.disconnect();
  }, []);

  // Follow a new business date, then an outside focus, while rendering instead of in effects.
  const [day, setDay] = useState(today);
  if (day !== today) {
    setDay(today);
    setAnchor(today);
    select('');
  }
  const [target, setTarget] = useState<Focus | null>(null);
  if (target !== focus) {
    setTarget(focus);
    if (focus) {
      if (focus.eventId) {
        const live = state.calendar.events.find(e => e.id === focus.eventId);
        if (live) {
          setAnchor(dateOf(live.start));
          select(live.id);
        } else if (state.calendar.deleted.some(e => e.id === focus.eventId)) {
          select('');
          setNotice('该日程已被删除，可在「已删除」中恢复');
        } else {
          setAnchor(dateOf(focus.start));
          select(items.find(t => t.start === focus.start && t.title === focus.title)?.id ?? '');
        }
      } else {
        setAnchor(dateOf(focus.start));
        select(items.find(t => t.start === focus.start && t.title === focus.title)?.id ?? '');
      }
    }
  }

  useEffect(() => {
    fetchDays(
      ticket,
      anchor,
      count,
      0,
      days => {
        setWeek(days);
        setError('');
      },
      () => setError('无法加载日历'),
    );
  }, [anchor, count]);

  useEffect(() => {
    if (!hours.current) return;
    const resolvedStart =
      (focus?.eventId && state.calendar.events.find(e => e.id === focus.eventId)?.start) || focus?.start;
    const pos = resolvedStart && week.includes(dateOf(resolvedStart)) ? minutes(resolvedStart) / 60 - 1.5 : 7.72;
    hours.current.scrollTop = Math.max(0, pos * unit);
  }, [unit, week, focus, state.calendar.events]);

  useEffect(() => {
    if (!notice) return;
    const handle = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(handle);
  }, [notice]);

  function move(offset: number) {
    select('');
    // Even when today's anchor is unchanged, supersede an in-flight page request.
    const base = offset === 0 ? today : anchor;
    fetchDays(
      ticket,
      base,
      count,
      offset,
      days => {
        setAnchor(offset === 0 ? today : days[0]);
        setWeek(days);
        setError('');
      },
      () => setError('无法加载日历'),
    );
  }

  function add() {
    const example =
      items.find(e => e.id === selected && e.color === 'green') ??
      items.find(e => e.color === 'green' && week.includes(dateOf(e.start)));
    setModal(
      example
        ? {kind: 'create', date: dateOf(example.start), start: hm(example.start), end: hm(example.end)}
        : {kind: 'create', date: anchor, start: '10:00', end: '11:00'},
    );
  }

  async function toggleLock(ev: LocalEvent) {
    const res = await mutate('/calendar/events/' + ev.id, {locked: !ev.locked, expectedVersion: ev.version}, 'PATCH');
    if (res) setNotice(ev.locked ? '已解锁日程' : '已锁定日程');
  }

  async function removeEvent(ev: LocalEvent) {
    const res = await mutate('/calendar/events/' + ev.id, {expectedVersion: ev.version}, 'DELETE');
    if (res) {
      select('');
      setNotice('已移至「已删除」，可随时恢复');
    }
  }

  async function restoreEvent(ev: LocalEvent) {
    const res = await mutate('/calendar/events/' + ev.id + '/restore', {expectedVersion: ev.version}, 'POST');
    if (res) {
      setModal(null);
      setAnchor(dateOf(ev.start));
      select(ev.id);
      setNotice(res.overlaps?.length ? '已恢复日程，但与现有日程存在时间重叠' : '已恢复日程');
    }
  }

  return (
    <section
      className="column"
      id="calendar"
      aria-label="本地日历"
      style={{'--days': count, '--hour': unit + 'px', '--count': 24} as CSSProperties}
    >
      <div className="row toolbar">
        <h2>
          {anchor.slice(0, 4)} 年 {Number(anchor.slice(5, 7))} 月
        </h2>
        <button className="icon" aria-label="上一页" onClick={() => move(-count)}>
          <ChevronLeft />
        </button>
        <button className="icon" aria-label="下一页" onClick={() => move(count)}>
          <ChevronRight />
        </button>
        <button
          className="outline"
          onClick={() => move(0)}
        >
          今天
        </button>
        <div className="push seg">
          {[3, 7].map(v => (
            <button key={v} className={count === v ? 'active' : ''} onClick={() => setView(v)}>
              {v === 3 ? '三日' : '周'}
            </button>
          ))}
        </div>
        <button onClick={add} disabled={busy} className="primary" aria-label="新建日程">
          <Plus />
          日程
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="cal-notice">
          {notice}
        </p>
      )}
      <div className="days">
        <span className="zone">UTC+8</span>
        {week.map(d => (
          <div className={'day ' + (today === d ? 'now' : '')} key={d}>
            {weekday(d)}
            <b>{Number(d.slice(8))}</b>
          </div>
        ))}
      </div>
      <div id="hours" ref={hours}>
        <div className="sheet">
          <div className="axis">
            {Array.from({length: 23}, (_, i) => (
              <span key={i} style={{top: unit * (i + 1)}}>
                {String(i + 1).padStart(2, '0')}:00
              </span>
            ))}
          </div>
          {week.map(d => (
            <div
              key={d}
              className={'track ' + (today === d ? 'today' : ['周六', '周日'].includes(weekday(d)) ? 'weekend' : '')}
            >
              {layout(items.filter(e => dateOf(e.start) === d)).map(({e, column, width}) => {
                const height = ((minutes(e.end) - minutes(e.start)) * unit) / 60 - 4;
                const lockTag = e.event?.locked ? ' · 已锁定' : '';
                const info = [e.title, short(d), hm(e.start) + ' – ' + hm(e.end), labels[e.color] + lockTag].join(' · ');
                return (
                  <button
                    key={e.id}
                    onClick={() => select(e.id)}
                    title={info}
                    aria-label={info}
                    className={'event ' + e.color + (selected === e.id ? ' selected' : '')}
                    style={{
                      top: (minutes(e.start) * unit) / 60 + 2,
                      height: Math.max(16, height),
                      width: 'calc(' + width + '% - 4px)',
                      left: 'calc(' + column * width + '% + 2px)',
                    }}
                  >
                    <b className="event-title">
                      {e.event?.locked && <Lock size={11} className="lock-icon" />}
                      <span className="cut">{e.title}</span>
                    </b>
                    {height >= 35 && <time>{hm(e.start)}</time>}
                  </button>
                );
              })}
              {today === d && <div className="now-line" style={{top: (minutes(state.now) * unit) / 60}} />}
            </div>
          ))}
        </div>
      </div>
      <footer className="row cal-foot wrap">
        {active ? (
          <>
            <strong className="cut">{active.title}</strong>
            <span>
              {short(active.start)} {hm(active.start)} – {hm(active.end)} · {labels[active.color]}
              {active.event ? (active.event.locked ? ' · 已锁定' : ' · 可调整') : ''}
            </span>
            {active.event && (
              <div className="row push">
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => setModal({kind: 'edit', event: active.event!})}
                >
                  <Pencil size={13} />
                  编辑
                </button>
                <button className="outline" disabled={busy} onClick={() => void toggleLock(active.event!)}>
                  {active.event.locked ? <LockOpen size={13} /> : <Lock size={13} />}
                  {active.event.locked ? '解锁' : '锁定'}
                </button>
                <button className="outline warn" disabled={busy} onClick={() => void removeEvent(active.event!)}>
                  <Trash2 size={13} />
                  删除
                </button>
              </div>
            )}
            <button className="icon" aria-label="关闭详情" onClick={() => select('')}>
              <X />
            </button>
          </>
        ) : (
          <>
            {(Object.keys(labels) as Color[])
              .filter(c => !['yellow', 'red'].includes(c) || items.some(e => e.color === c))
              .map(c => (
                <span key={c} className={'row legend ' + c}>
                  {labels[c]}
                </span>
              ))}
            <div className="row push">
              {state.calendar.deleted.length > 0 && (
                <button className="flat" disabled={busy} onClick={() => setModal({kind: 'deleted'})}>
                  已删除 ({state.calendar.deleted.length})
                </button>
              )}
              <span>{state.mode === 'personal' ? '本地持久化日历' : '开发日历'}</span>
            </div>
          </>
        )}
      </footer>
      {modal?.kind === 'deleted' ? (
        <DeletedDialog
          deleted={state.calendar.deleted}
          busy={busy}
          onRestore={ev => void restoreEvent(ev)}
          close={() => setModal(null)}
        />
      ) : modal ? (
        <EventDialog
          draft={modal}
          mutate={mutate}
          busy={busy}
          close={res => {
            setModal(null);
            if (res?.date) {
              setAnchor(res.date);
              if (res.overlaps) setNotice('已保存日程，但与现有日程存在时间重叠');
            }
          }}
        />
      ) : null}
    </section>
  );
}
