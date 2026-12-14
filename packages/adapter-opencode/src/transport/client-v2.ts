/** OpenCode 2.5.1's HttpApi wraps successful entity reads in { data }. */
import { OpenCodeHttpTransport, type OpenCodePromptBody, type OpenCodeSessionModel } from './client.js';

export interface OpenCodeV2Session {
  id: string;
  location: { directory: string };
  title?: string;
  model?: OpenCodeSessionModel;
}

export interface OpenCodeV2Form {
  id: string;
  sessionID: string;
  title: string;
  fields: Array<{
    key: string;
    title?: string;
    type: string;
    options?: Array<{ label: string; value: string }>;
    custom?: boolean;
    hidden?: boolean;
    when?: unknown[];
  }>;
}

const sessionPath = (id: string) => {
  if (!/^ses_[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid OpenCode 2 session ID');
  return '/api/session/' + id;
};

export class OpenCodeV2Client extends OpenCodeHttpTransport {
  private async data<T>(path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const response = await this.request<{ data: T }>(body === undefined ? 'GET' : 'POST', path, {
      body,
      ...(query ? { query } : {}),
    });
    if (!response || response.data === undefined) throw new Error('Missing OpenCode 2 response data');
    return response.data;
  }

  async createSession(options: {
    title?: string;
    agent?: string;
    model?: OpenCodeSessionModel;
    permissions?: unknown[];
  }) {
    const session = await this.data<OpenCodeV2Session>('/api/session', {
      location: { directory: this.directory },
      ...options,
    });
    return this.validateSession(session);
  }

  // Resume is deliberately a read. Never accept settings here that a GET cannot apply.
  async getSession(id: string) {
    const session = await this.data<OpenCodeV2Session>(sessionPath(id));
    return this.validateSession(session, id);
  }

  private validateSession(session: OpenCodeV2Session, resume?: string) {
    if (
      !session.id ||
      (resume !== undefined && session.id !== resume) ||
      typeof session.location?.directory !== 'string'
    )
      throw new Error('Unexpected OpenCode 2 session identity');
    sessionPath(session.id);
    return session;
  }

  async snapshot(sessionID: string) {
    const base = sessionPath(sessionID);
    const [context, permissions, forms] = await Promise.all([
      this.data<Record<string, unknown>[]>(base + '/context'),
      this.data<Record<string, unknown>[]>(base + '/permission'),
      this.data<OpenCodeV2Form[]>(base + '/form'),
    ]);
    return { context, permissions, forms };
  }

  async submitPrompt(sessionID: string, body: OpenCodePromptBody): Promise<void> {
    const receipt = await this.data<{ id: string; sessionID: string }>(sessionPath(sessionID) + '/prompt', {
      id: body.messageID,
      text: body.parts.map((part) => part.text).join(''),
    });
    if (receipt.id !== body.messageID || receipt.sessionID !== sessionID)
      throw new Error('Unexpected OpenCode prompt receipt');
  }

  async abort(sessionID: string) {
    const result = await this.request<{ interrupted: boolean }>('POST', sessionPath(sessionID) + '/interrupt');
    return result.interrupted === true;
  }

  async replyPermission(sessionID: string, requestID: string, decision: 'once' | 'always' | 'reject') {
    if (!/^per_[A-Za-z0-9_-]+$/.test(requestID)) return false;
    await this.request('POST', sessionPath(sessionID) + '/permission/' + requestID + '/reply', {
      body: { decision },
      expected: [204],
    });
    return true;
  }

  async replyQuestion(sessionID: string, requestID: string, answers?: string[][]) {
    if (!/^frm_[A-Za-z0-9_-]+$/.test(requestID)) return false;
    const path = sessionPath(sessionID) + '/form/' + requestID;
    if (!answers) {
      await this.request('DELETE', path, { expected: [204] });
      return true;
    }
    // A positional reply can only address flat string/choice forms. Leave conditional and typed forms to the native TUI.
    const form = (await this.data<OpenCodeV2Form[]>(sessionPath(sessionID) + '/form')).find(
      (f) => f.id === requestID && f.sessionID === sessionID,
    );
    if (!form || form.fields.length !== answers.length) return false;
    const answer: Record<string, string | string[]> = Object.create(null);
    for (const [index, field] of form.fields.entries()) {
      if (field.hidden || field.when?.length || !['string', 'multiselect'].includes(field.type)) return false;
      const values = answers[index]!.map(
        (label) => field.options?.find((option) => option.label === label)?.value ?? label,
      );
      if (field.type === 'string' && values.length !== 1) return false;
      answer[field.key] = field.type === 'string' ? values[0]! : values;
    }
    await this.request('POST', path + '/reply', { body: { answer }, expected: [204] });
    return true;
  }

  trackedDiff() {
    return this.data<unknown[]>('/api/vcs/diff', undefined, { 'location[directory]': this.directory, mode: 'working' });
  }
}
