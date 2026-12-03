import type {Prompt} from './api.js';

const PENDING_KEY = 'durable-mvp-pending';
const CHANNEL_NAME = 'personal-agent-pending';

type PendingSyncMessage =
  | {type: 'pending-request'; senderId: string}
  | {type: 'pending-update'; senderId: string; pending: Prompt | null};

function createSenderId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const senderId = createSenderId();
let sharedChannel: BroadcastChannel | null | undefined;

function getChannel(): BroadcastChannel | null {
  if (sharedChannel !== undefined) return sharedChannel;
  if (typeof BroadcastChannel === 'undefined') {
    sharedChannel = null;
    return null;
  }
  try {
    sharedChannel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    sharedChannel = null;
  }
  return sharedChannel;
}

function post(message: PendingSyncMessage): void {
  const channel = getChannel();
  if (!channel) return;
  try {
    channel.postMessage(message);
  } catch {
    // Ignore closed or unavailable channel.
  }
}

function normalizePendingPrompt(value: unknown): Prompt | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('text' in value) ||
    !('requestId' in value) ||
    typeof value.text !== 'string' ||
    typeof value.requestId !== 'string'
  ) {
    return null;
  }
  const conversationId =
    'conversationId' in value &&
    typeof value.conversationId === 'number' &&
    Number.isSafeInteger(value.conversationId) &&
    value.conversationId > 0
      ? value.conversationId
      : undefined;
  return {
    text: value.text,
    requestId: value.requestId,
    ...(conversationId !== undefined ? {conversationId} : {}),
  };
}

function persistPendingPrompt(prompt: Prompt | null): void {
  try {
    if (prompt === null) {
      sessionStorage.removeItem(PENDING_KEY);
    } else {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify(prompt));
    }
  } catch {
    // Ignore storage unavailability.
  }
}

export function samePendingPrompt(a: Prompt | null, b: Prompt | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.requestId === b.requestId && a.text === b.text && a.conversationId === b.conversationId;
}

export function readPendingPrompt(): Prompt | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    return normalizePendingPrompt(JSON.parse(raw));
  } catch {
    // Invalid session data cannot be retried.
    return null;
  }
}

export function writePendingPrompt(prompt: Prompt | null): void {
  const normalized = prompt === null ? null : normalizePendingPrompt(prompt);
  persistPendingPrompt(normalized);
  post({type: 'pending-update', senderId, pending: normalized});
}

export function setupPendingSync(
  getCurrent: () => Prompt | null,
  onRemotePending: (pending: Prompt | null) => void,
): () => void {
  const channel = getChannel();
  if (!channel) return () => {};

  const handleMessage = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!data || typeof data !== 'object' || !('type' in data) || !('senderId' in data)) return;
    if (typeof data.senderId !== 'string' || data.senderId === senderId) return;

    if (data.type === 'pending-request') {
      const current = getCurrent();
      if (current !== null) {
        post({type: 'pending-update', senderId, pending: current});
      }
      return;
    }

    if (data.type === 'pending-update' && 'pending' in data) {
      const incoming = data.pending === null ? null : normalizePendingPrompt(data.pending);
      if (data.pending !== null && incoming === null) return;
      persistPendingPrompt(incoming);
      onRemotePending(incoming);
    }
  };

  channel.addEventListener('message', handleMessage);
  post({type: 'pending-request', senderId});

  return () => {
    channel.removeEventListener('message', handleMessage);
  };
}
