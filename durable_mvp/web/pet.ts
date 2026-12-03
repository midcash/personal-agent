import {HttpStatusError, loadState, sendAction, sendPrompt} from './api.js';
import type {CalendarEvent, PendingEvent, Prompt, State} from './api.js';
import {element, errorMessage, setText} from './dom.js';
import {readPendingPrompt, samePendingPrompt, setupPendingSync, writePendingPrompt} from './pending-sync.js';
import {createPetCat} from './pet-cat.js';
import type {PetMood} from './pet-cat.js';

interface DesktopPetBridge {
  setIgnoreMouseEvents(ignore: boolean): void;
  moveWindow(dx: number, dy: number): void;
  openPanel(conversationId?: number): void;
  quitApp(): void;
}

declare global {
  interface Window {
    desktopPet?: DesktopPetBridge;
  }
}

type PetState = State & {fatal?: boolean};
type PetMessage = State['messages'][number] & {error?: boolean};

const CONVERSATION_KEY = 'personal-agent-conversation-id';
const DISPLAY_ZONE = 'Etc/GMT-8';
const HAPPY_DURATION_MS = 3500;
const MAX_VISIBLE_MESSAGES = 24;

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: DISPLAY_ZONE,
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const bridge = window.desktopPet;
if (!bridge) {
  document.body.classList.add('browser-preview');
}

const stageEl = element('pet-stage');
const bubbleEl = element('pet-bubble');
const alertBadgeEl = element('pet-alert-badge', HTMLButtonElement);
const hitboxEl = element('pet-hitbox');
const canvasEl = element('pet-canvas', HTMLCanvasElement);
const pendingSectionEl = element('pet-pending');
const pendingListEl = element('pet-pending-list');
const messagesScrollEl = element('pet-messages-scroll');
const messagesEl = element('pet-messages');
const errorBarEl = element('pet-error-bar');
const retryBtn = element('pet-retry', HTMLButtonElement);
const composerForm = element('pet-composer', HTMLFormElement);
const composerInput = element('pet-input', HTMLTextAreaElement);
const sendBtn = element('pet-send', HTMLButtonElement);
const cancelBtn = element('pet-cancel', HTMLButtonElement);
const moodDotEl = element('pet-mood-dot');
const openPanelBtn = element('pet-open-panel', HTMLButtonElement);
const bubbleCloseBtn = element('pet-bubble-close', HTMLButtonElement);
const actionCalendarBtn = element('action-calendar', HTMLButtonElement);
const actionChatBtn = element('action-chat', HTMLButtonElement);
const actionQuitBtn = element('action-quit', HTMLButtonElement);

if (bridge) {
  actionQuitBtn.hidden = false;
}

const cat = createPetCat(canvasEl);

let activeConversationId = readSavedConversationId();
let deferredConversationSync: {hasValue: boolean; id: number | undefined} = {hasValue: false, id: undefined};
let pending = readPendingPrompt();
let sending = false;
let healthy = false;
let current: PetState | undefined;
let refreshId = 0;
let connectionError = false;
let bubbleOpen = false;
let errorText = '';

let renderedMessagesSig = '';
let renderedPendingSig = '';
let renderedConversationId: number | undefined;
let lastObservedConversationId: number | undefined;
let lastAssistantReplyCount = 0;
let lastUnresolvedIds = new Set<string>();
let happyUntil = 0;
let happyTimer: number | undefined;

// Electron click-through mouse-event state
let lastIgnoreMouse: boolean | null = null;
let pointerDown = false;
let dragging = false;
let activePointerId: number | null = null;
let startScreenX = 0;
let startScreenY = 0;
let lastScreenX = 0;
let lastScreenY = 0;
let previewOffsetX = 0;
let previewOffsetY = 0;

function readSavedConversationId(): number | undefined {
  try {
    const raw = localStorage.getItem(CONVERSATION_KEY);
    if (!raw || !/^[1-9]\d*$/.test(raw)) return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function saveConversationId(id: number | undefined): void {
  try {
    if (id === undefined) localStorage.removeItem(CONVERSATION_KEY);
    else localStorage.setItem(CONVERSATION_KEY, String(id));
  } catch {
    // Ignore storage unavailability.
  }
}

function clearDeferredConversationSync(): void {
  deferredConversationSync = {hasValue: false, id: undefined};
}

function applyDeferredConversationSync(): boolean {
  if (!deferredConversationSync.hasValue || sending || pending) return false;
  const nextId = deferredConversationSync.id;
  clearDeferredConversationSync();
  if (nextId === activeConversationId) return false;
  activeConversationId = nextId;
  return true;
}

function formatRange(start: string, end: string): string {
  return `${timeFormatter.format(new Date(start))} — ${timeFormatter.format(new Date(end))}`;
}

function formatConflicts(conflicts: CalendarEvent[] | undefined): string {
  if (!conflicts || conflicts.length === 0) return '与已有日程时间重叠';
  return '重叠：' + conflicts.map(ev => `${ev.title}（${formatRange(ev.start, ev.end)}）`).join('；');
}

function getUnresolvedPending(state: PetState | undefined): [string, PendingEvent][] {
  if (!state) return [];
  return Object.entries(state.calendar.pending).filter(([, item]) => !item.result);
}

function isTextInputFocused(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  );
}

function setIgnoreMouse(ignore: boolean): void {
  if (!bridge) return;
  if (lastIgnoreMouse === ignore) return;
  lastIgnoreMouse = ignore;
  bridge.setIgnoreMouseEvents(ignore);
}

function evaluateMouseIgnore(target: EventTarget | null): void {
  if (!bridge) return;
  const overInteractive = target instanceof Element && Boolean(target.closest('.pet-interactive'));
  const isInteractive = dragging || isTextInputFocused() || overInteractive;
  setIgnoreMouse(!isInteractive);
}

if (bridge) {
  setIgnoreMouse(true);
}

document.addEventListener('pointermove', event => {
  evaluateMouseIgnore(event.target);
});

document.addEventListener('pointerleave', () => {
  if (!bridge) return;
  if (!dragging && !isTextInputFocused()) {
    setIgnoreMouse(true);
  }
});

document.addEventListener('focusin', () => {
  if (isTextInputFocused()) setIgnoreMouse(false);
});

document.addEventListener('focusout', () => {
  requestAnimationFrame(() => {
    if (!bridge || dragging || isTextInputFocused()) return;
    setIgnoreMouse(true);
  });
});

window.addEventListener('blur', () => {
  if (!bridge || dragging) return;
  if (document.activeElement instanceof HTMLElement && isTextInputFocused()) {
    document.activeElement.blur();
  }
  setIgnoreMouse(true);
});

function setError(message: string): void {
  errorText = message;
  setText('pet-error', message);
  errorBarEl.hidden = !message && !pending;
}

function canQueuePrompt(): boolean {
  return healthy && !current?.fatal && !sending && !current?.busy && !pending;
}

function openCalendarPanel(): void {
  const convId = current?.conversationId ?? activeConversationId;
  if (bridge) {
    bridge.openPanel(convId);
  } else {
    window.open('/', '_blank');
  }
}

function setBubbleOpen(open: boolean, focusInput = false): void {
  if (bubbleOpen === open) {
    if (open && focusInput) composerInput.focus();
    return;
  }
  bubbleOpen = open;
  bubbleEl.hidden = !open;
  hitboxEl.setAttribute('aria-expanded', String(open));
  updateAlertBadge();
  if (open) {
    requestAnimationFrame(() => {
      messagesScrollEl.scrollTop = messagesScrollEl.scrollHeight;
      if (focusInput) composerInput.focus();
    });
  } else if (document.activeElement === composerInput) {
    composerInput.blur();
  }
}

function updateAlertBadge(): void {
  const unresolved = getUnresolvedPending(current);
  const showBadge = healthy && !current?.fatal && unresolved.length > 0 && !bubbleOpen;
  alertBadgeEl.hidden = !showBadge;
  if (showBadge) {
    setText('pet-alert-text', `${unresolved.length} 条待确认日程`);
  }
}

function computeMood(): PetMood {
  if (!healthy || current?.fatal) return 'sleeping';
  if (sending || current?.busy) return 'thinking';
  if (Date.now() < happyUntil) return 'happy';
  if (getUnresolvedPending(current).length > 0) return 'alert';
  return 'idle';
}

function syncMood(): void {
  const mood = computeMood();
  cat.setMood(mood);
  moodDotEl.dataset.mood = mood;
}

function triggerHappy(): void {
  happyUntil = Date.now() + HAPPY_DURATION_MS;
  if (happyTimer !== undefined) window.clearTimeout(happyTimer);
  happyTimer = window.setTimeout(() => {
    happyTimer = undefined;
    syncMood();
  }, HAPPY_DURATION_MS + 40);
  syncMood();
}

function updateControls(): void {
  const canSend = canQueuePrompt();
  sendBtn.disabled = !canSend;
  cancelBtn.hidden = !current?.busy;
  cancelBtn.disabled = !healthy || !!current?.fatal || !current?.busy || sending;

  retryBtn.hidden = !pending;
  retryBtn.disabled = !healthy || !!current?.fatal || sending;
  errorBarEl.hidden = !errorText && !pending;

  let statusText = '就绪 · Enter 发送';
  if (!healthy) statusText = '连接中断，等待恢复…';
  else if (current?.fatal) statusText = '服务异常，请重启';
  else if (pending) statusText = '上次请求未确认，可重试';
  else if (sending || current?.busy) statusText = '小橘思考中…';
  setText('pet-status', statusText);

  let pendingHint = '';
  if (!healthy) pendingHint = '连接中断';
  else if (current?.fatal) pendingHint = '服务异常';
  else if (pending) pendingHint = '请先重试待发请求';
  else if (sending || current?.busy) pendingHint = '会话处理中';
  else pendingHint = 'UTC+8';
  setText('pet-pending-hint', pendingHint);

  for (const button of pendingListEl.querySelectorAll('button')) {
    button.disabled = !canSend;
  }

  updateAlertBadge();
  syncMood();
}

function renderPending(state: PetState): void {
  const unresolved = getUnresolvedPending(state);
  const sig = JSON.stringify(unresolved);
  if (sig === renderedPendingSig) return;
  renderedPendingSig = sig;

  pendingListEl.replaceChildren();
  pendingSectionEl.hidden = unresolved.length === 0;
  if (unresolved.length === 0) return;

  setText('pet-pending-title', `待确认日程（${unresolved.length}）`);
  const disabled = !canQueuePrompt();

  for (const [id, item] of unresolved) {
    const card = document.createElement('article');
    card.className = 'pending-card';

    const meta = document.createElement('div');
    meta.className = 'pending-meta';

    const title = document.createElement('div');
    title.className = 'pending-event-title';
    title.textContent = item.event.title;

    const range = document.createElement('div');
    range.className = 'pending-event-time';
    range.textContent = formatRange(item.event.start, item.event.end);

    const conflicts = document.createElement('div');
    conflicts.className = 'pending-event-conflict';
    conflicts.textContent = formatConflicts(item.conflicts);

    meta.append(title, range, conflicts);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pending-confirm-btn';
    button.textContent = item.updateId ? '确认修改' : '确认创建';
    button.disabled = disabled;
    button.onclick = () => queuePrompt(`确认重叠 ${id}`);

    card.append(meta, button);
    pendingListEl.append(card);
  }
}

function renderMessages(state: PetState): void {
  const visible = state.messages
    .filter(msg => Boolean(msg.text || msg.calls.length))
    .slice(-MAX_VISIBLE_MESSAGES);
  const sig = JSON.stringify(visible);
  const switched = renderedConversationId !== undefined && renderedConversationId !== state.conversationId;
  renderedConversationId = state.conversationId;

  if (sig === renderedMessagesSig && !switched) return;

  const follow =
    switched ||
    renderedMessagesSig === '' ||
    messagesScrollEl.scrollHeight - messagesScrollEl.scrollTop - messagesScrollEl.clientHeight < 100;
  renderedMessagesSig = sig;

  messagesEl.replaceChildren();
  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pet-empty';
    empty.textContent = '喵～告诉我日程安排，或随便聊聊吧。';
    messagesEl.append(empty);
    return;
  }

  for (const message of visible) {
    const item = document.createElement('article');
    item.className = `pet-msg ${message.role}`;

    const text = document.createElement('p');
    text.textContent = message.text || (message.calls.length ? '正在处理工具调用…' : '');
    item.append(text);

    if (message.calls.length > 0) {
      const tools = document.createElement('small');
      tools.className = 'pet-msg-tools';
      tools.textContent = `工具：${message.calls.join(', ')}`;
      item.append(tools);
    }

    messagesEl.append(item);
  }

  if (follow && bubbleOpen) {
    requestAnimationFrame(() => {
      messagesScrollEl.scrollTop = messagesScrollEl.scrollHeight;
    });
  }
}

function observeMoodTransitions(state: PetState): void {
  const messages = state.messages as PetMessage[];
  const assistantCount = messages.filter(m => m.role === 'assistant' && !m.error && Boolean(m.text.trim())).length;
  const unresolvedIds = new Set(getUnresolvedPending(state).map(([id]) => id));

  if (lastObservedConversationId === state.conversationId) {
    let confirmationResolved = false;
    for (const prevId of lastUnresolvedIds) {
      if (!unresolvedIds.has(prevId)) {
        const entry = state.calendar.pending[prevId];
        if (!entry || entry.result !== undefined) {
          confirmationResolved = true;
          break;
        }
      }
    }
    const newReplyWithoutNewAlert = assistantCount > lastAssistantReplyCount && unresolvedIds.size === 0;
    if (confirmationResolved || newReplyWithoutNewAlert) {
      triggerHappy();
    }
  }

  lastObservedConversationId = state.conversationId;
  lastAssistantReplyCount = assistantCount;
  lastUnresolvedIds = unresolvedIds;
}

function renderState(state: PetState): void {
  const modeLabel =
    state.mode === 'offline' ? '离线演示' : `DeepSeek · ${state.model.modelId}`;
  setText('pet-mode', modeLabel);
  renderPending(state);
  renderMessages(state);
  observeMoodTransitions(state);
}

async function refresh(): Promise<void> {
  const id = ++refreshId;
  applyDeferredConversationSync();
  try {
    let state: PetState;
    try {
      state = (await loadState(activeConversationId)) as PetState;
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404 && activeConversationId !== undefined) {
        activeConversationId = undefined;
        if (!deferredConversationSync.hasValue) saveConversationId(undefined);
        state = (await loadState()) as PetState;
      } else {
        throw error;
      }
    }
    if (id !== refreshId) return;

    healthy = true;
    if (deferredConversationSync.hasValue && !sending && !pending) {
      const nextId = deferredConversationSync.id;
      clearDeferredConversationSync();
      if (nextId !== state.conversationId) {
        activeConversationId = nextId;
        await refresh();
        return;
      }
    }
    current = state;
    if (!deferredConversationSync.hasValue) {
      activeConversationId = state.conversationId;
      saveConversationId(state.conversationId);
    }
    renderState(state);

    if (connectionError) {
      connectionError = false;
      setError('');
    }
  } catch (error) {
    if (id !== refreshId) return;
    healthy = false;
    connectionError = true;
    setText('pet-mode', '连接中断');
    setError(errorMessage(error));
  }
  updateControls();
}

function queuePrompt(text: string): void {
  const trimmed = text.trim();
  if (!canQueuePrompt() || !trimmed) return;
  const conversationId = current?.conversationId ?? activeConversationId;
  pending = {
    text,
    requestId: crypto.randomUUID(),
    ...(conversationId !== undefined ? {conversationId} : {}),
  };
  writePendingPrompt(pending);
  void submitPrompt(pending);
}

async function submitPrompt(prompt: Prompt): Promise<void> {
  sending = true;
  updateControls();
  setError('');
  try {
    await sendPrompt(prompt);
    if (composerInput.value === prompt.text) {
      composerInput.value = '';
      autoResizeComposer();
    }
    pending = null;
    writePendingPrompt(null);
  } catch (error) {
    setError(`${errorMessage(error)}。请求未确认，可用相同 ID 重试。`);
  } finally {
    sending = false;
    applyDeferredConversationSync();
    await refresh();
  }
}

function autoResizeComposer(): void {
  composerInput.style.height = '34px';
  const nextHeight = Math.min(76, Math.max(34, composerInput.scrollHeight));
  composerInput.style.height = `${nextHeight}px`;
  composerInput.style.overflowY = composerInput.scrollHeight > 76 ? 'auto' : 'hidden';
}

function applyPreviewTranslation(dx: number, dy: number): void {
  previewOffsetX += dx;
  previewOffsetY += dy;
  const maxLeft = Math.max(0, window.innerWidth - 160);
  const maxUp = Math.max(0, window.innerHeight - 160);
  previewOffsetX = Math.max(-maxLeft, Math.min(16, previewOffsetX));
  previewOffsetY = Math.max(-maxUp, Math.min(16, previewOffsetY));
  stageEl.style.transform = `translate(${previewOffsetX}px, ${previewOffsetY}px)`;
}

// Kitten pointer drag vs click
hitboxEl.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  pointerDown = true;
  dragging = false;
  activePointerId = event.pointerId;
  startScreenX = event.screenX;
  startScreenY = event.screenY;
  lastScreenX = event.screenX;
  lastScreenY = event.screenY;
  setIgnoreMouse(false);
  hitboxEl.setPointerCapture(event.pointerId);
});

hitboxEl.addEventListener('pointermove', event => {
  if (!pointerDown || event.pointerId !== activePointerId) return;
  const dist = Math.hypot(event.screenX - startScreenX, event.screenY - startScreenY);
  if (!dragging && dist > 5) {
    dragging = true;
    stageEl.classList.add('dragging');
    const initialDx = Math.round(event.screenX - startScreenX);
    const initialDy = Math.round(event.screenY - startScreenY);
    if (initialDx !== 0 || initialDy !== 0) {
      if (bridge) bridge.moveWindow(initialDx, initialDy);
      else applyPreviewTranslation(initialDx, initialDy);
    }
    lastScreenX = startScreenX + initialDx;
    lastScreenY = startScreenY + initialDy;
    return;
  }

  if (dragging) {
    const dx = Math.round(event.screenX - lastScreenX);
    const dy = Math.round(event.screenY - lastScreenY);
    if (dx !== 0 || dy !== 0) {
      if (bridge) bridge.moveWindow(dx, dy);
      else applyPreviewTranslation(dx, dy);
      lastScreenX += dx;
      lastScreenY += dy;
    }
  }
});

function finishPointerInteraction(event: PointerEvent, allowClick: boolean): void {
  if (!pointerDown || event.pointerId !== activePointerId) return;
  const wasDragging = dragging;
  pointerDown = false;
  dragging = false;
  activePointerId = null;
  stageEl.classList.remove('dragging');
  if (hitboxEl.hasPointerCapture(event.pointerId)) {
    hitboxEl.releasePointerCapture(event.pointerId);
  }
  if (allowClick && !wasDragging) {
    cat.triggerPurr();
    setBubbleOpen(!bubbleOpen, !bubbleOpen);
  }
  evaluateMouseIgnore(event.target);
}

hitboxEl.addEventListener('pointerup', event => finishPointerInteraction(event, true));
hitboxEl.addEventListener('pointercancel', event => finishPointerInteraction(event, false));

hitboxEl.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    cat.triggerPurr();
    setBubbleOpen(!bubbleOpen, !bubbleOpen);
  }
});

// Buttons & composer handlers
openPanelBtn.addEventListener('click', openCalendarPanel);
actionCalendarBtn.addEventListener('click', openCalendarPanel);
actionChatBtn.addEventListener('click', () => setBubbleOpen(!bubbleOpen, !bubbleOpen));
bubbleCloseBtn.addEventListener('click', () => setBubbleOpen(false));
alertBadgeEl.addEventListener('click', () => setBubbleOpen(true, false));

actionQuitBtn.addEventListener('click', () => {
  bridge?.quitApp();
});

composerForm.addEventListener('submit', event => {
  event.preventDefault();
  queuePrompt(composerInput.value);
});

composerInput.addEventListener('input', autoResizeComposer);
composerInput.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    queuePrompt(composerInput.value);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    setBubbleOpen(false);
  }
});

retryBtn.addEventListener('click', () => {
  if (pending && healthy && !current?.fatal && !sending) void submitPrompt(pending);
});

cancelBtn.addEventListener('click', async () => {
  if (!healthy || current?.fatal || !current?.busy || sending) return;
  sending = true;
  updateControls();
  setError('');
  try {
    await sendAction('/abort', current.conversationId);
  } catch (error) {
    setError(errorMessage(error));
  } finally {
    sending = false;
    applyDeferredConversationSync();
    await refresh();
  }
});

// Keep active conversation synced if main calendar panel changes it
window.addEventListener('storage', event => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  if (event.key !== CONVERSATION_KEY && event.key !== null) return;
  const nextId = readSavedConversationId();
  if (!healthy || sending || pending) {
    deferredConversationSync = {hasValue: true, id: nextId};
    return;
  }
  clearDeferredConversationSync();
  if (nextId !== activeConversationId) {
    activeConversationId = nextId;
    void refresh();
  }
});

setupPendingSync(
  () => pending,
  remotePending => {
    if (samePendingPrompt(pending, remotePending)) return;
    const hadPending = pending !== null;
    pending = remotePending;
    if (remotePending) {
      if (!connectionError && !errorText) {
        setError('有未确认提交的请求，可用相同 ID 重试。');
      }
    } else if (hadPending && !connectionError) {
      setError('');
    }
    const synced = !sending && applyDeferredConversationSync();
    updateControls();
    if (!sending && (synced || (hadPending && healthy))) {
      void refresh();
    }
  },
);

async function poll(): Promise<void> {
  await refresh();
  window.setTimeout(poll, 700);
}

void poll();
