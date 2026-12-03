import {createModels} from '@earendil-works/pi-ai/models';
import {deepseekProvider} from '@earendil-works/pi-ai/providers/deepseek';
import {fauxProvider, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory}
  from '@earendil-works/pi-ai/providers/faux';
import type {JsonObject, ModelRef} from '@earendil-works/pi-durable';

const jsonCommands: ReadonlyMap<string, string> = new Map([
  ['/calendar', 'create_calendar_event'],
  ['/events', 'list_calendar_events'],
  ['/update', 'update_calendar_event'],
  ['/delete', 'delete_calendar_event'],
  ['/ego', 'ego_browser'],
]);

const demoCommands: ReadonlyMap<string, string> = new Map([
  ['/note', 'save_note'],
  ['/slow', 'slow_echo'],
  ['/fail', 'fail_demo'],
]);

function parseOptionalJsonObject(raw: string): JsonObject | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
  } catch {
    // Not a JSON object.
  }
  return null;
}

const respondOffline: FauxResponseFactory = request => {
  const index = request.messages.findLastIndex(message => message.role === 'user');
  const user = request.messages[index];
  const text = user?.role === 'user' ? user.content : '';
  const result = request.messages.slice(index + 1).findLast(message => message.role === 'toolResult');
  if (result) return fauxAssistantMessage((result.isError ? '工具失败：' : '工具结果：') +
    result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'));

  const [command = '', ...rest] = String(text).split(' ');
  if (command === '/now') return fauxAssistantMessage(fauxToolCall('get_current_time', {}), {stopReason: 'toolUse'});
  if (command === '/read-note') {
    const rawArgs = rest.join(' ').trim();
    if (!rawArgs) return fauxAssistantMessage(fauxToolCall('read_note', {}), {stopReason: 'toolUse'});
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return fauxAssistantMessage(fauxToolCall('read_note', parsed), {stopReason: 'toolUse'});
      }
    } catch {
      // Fall through to invalid JSON response.
    }
    return fauxAssistantMessage('请提供有效 JSON 参数；离线模式不具备自然语言理解能力。');
  }
  if (command === '/search') {
    const rawArgs = rest.join(' ').trim();
    const parsed = parseOptionalJsonObject(rawArgs);
    return fauxAssistantMessage(
      fauxToolCall('web_search', parsed ?? {query: rawArgs}),
      {stopReason: 'toolUse'},
    );
  }
  if (command === '/fetch') {
    const rawArgs = rest.join(' ').trim();
    const parsed = parseOptionalJsonObject(rawArgs);
    return fauxAssistantMessage(
      fauxToolCall('web_fetch', parsed ?? {url: rawArgs}),
      {stopReason: 'toolUse'},
    );
  }
  const jsonTool = jsonCommands.get(command);
  if (jsonTool) {
    try {
      return fauxAssistantMessage(fauxToolCall(jsonTool, JSON.parse(rest.join(' '))), {stopReason: 'toolUse'});
    } catch {
      return fauxAssistantMessage('请提供有效 JSON 参数；离线模式不具备自然语言理解能力。');
    }
  }
  if (command === '确认重叠') return fauxAssistantMessage(
    fauxToolCall('create_calendar_event', {confirmationId: rest.join(' ')}), {stopReason: 'toolUse'});
  const demoTool = demoCommands.get(command);
  if (demoTool) return fauxAssistantMessage(
    fauxToolCall(demoTool, demoTool === 'fail_demo' ? {} : {text: rest.join(' ')}), {stopReason: 'toolUse'});
  return fauxAssistantMessage('离线回显（非真实模型）：' + text);
};

export function configureModels(offline: boolean, event: (kind: 'model') => void) {
  const models = createModels();
  let model: ModelRef;
  let availableModels: ModelRef[];
  if (offline) {
    const faux = fauxProvider();
    const base = faux.provider;
    models.setProvider({
      ...base,
      streamSimple: (...args) => {
        // Replenish scripted responses rather than imposing a finite conversation length.
        faux.appendResponses([respondOffline]);
        return base.streamSimple(...args);
      },
    });
    model = {provider: 'faux', modelId: 'faux-1'};
    availableModels = [model];
  } else {
    const provider = deepseekProvider();
    const knownModels = provider.getModels();
    const modelId = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
    const known = knownModels.find(candidate => candidate.id === modelId);
    if (!known) throw new Error('DEEPSEEK_MODEL is not in the locked pi-ai catalog. Supported: ' +
      knownModels.map(candidate => candidate.id).join(', '));
    // Model transport, authentication and streaming remain entirely in pi-ai.
    const baseUrlOverride = process.env.DEEPSEEK_BASE_URL;
    const configured = knownModels.map(candidate => ({
      ...candidate,
      baseUrl: baseUrlOverride || candidate.baseUrl,
    }));
    models.setProvider({...provider, getModels: () => configured});
    model = {provider: 'deepseek', modelId};
    availableModels = configured.map(candidate => ({provider: 'deepseek', modelId: candidate.id}));
  }
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (...args) => { event('model'); return stream(...args); };
  return {models, model, availableModels};
}
