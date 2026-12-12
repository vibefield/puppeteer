import type { ModelEvent } from '@vibefield/puppeteer-core';
import { kimiRecord, kimiString } from './types.js';

/** Kimi profile/request model facts -> Core model events. */
export function normalizeKimiModel(type: string, body: Record<string, unknown>): ModelEvent[] | undefined {
  // Since 2.10.0 the normal journal can omit llm.request. The reply attribution
  // on turn.ended excludes intermediate steps and subagent requests.
  if (type === 'turn.ended') {
    const reply = kimiRecord(body.replyModel);
    const id = kimiString(reply?.model);
    const provider = kimiString(reply?.provider);
    return id ? [{ type: 'model:updated', intent: 'observed', model: { id, ...(provider ? { provider } : {}) } }] : [];
  }
  const intent = type === 'profile.bind' ? 'configured' : type === 'llm.request' ? 'observed' : undefined;
  if (!intent) return undefined;
  const model = kimiString(type === 'profile.bind' ? body.modelAlias : body.model);
  return model ? [{ type: 'model:updated', intent, model: { id: model, provider: 'moonshot-ai' } }] : [];
}
