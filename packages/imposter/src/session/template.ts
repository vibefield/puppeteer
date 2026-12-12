/**
 * Payload templating, shared by the op timeline and the scenario runner.
 *
 * It lives in one module on purpose: ops and scenarios both emit onto the same
 * channels, so if they substituted differently the same template string would
 * mean two things depending on which layer ran it — the kind of quiet
 * divergence docs/archive/IMPOSTER.md §2 exists to prevent.
 *
 * Supported forms:
 *   "$<scope>.<field>"  scoped lookup — `$op.tool`, `$stimulus.text`
 *   "$uuid" | "$uuid:name"  stable per run; the same name yields the same uuid,
 *                           which is what correlates a prompt_id across events
 *   "$nativeId:<prefix>:<name>"  stable prefixed id such as `msg_<hex>`
 *   "$now"              ISO timestamp at substitution time
 *   "$nowSeconds"       Unix epoch seconds
 *   "$<binding>"        whole-string binding — `$sessionId`, `$cwd`
 *   "$string:<template>" coerce one resolved primitive binding to a string
 *   "$encodeURIComponent:<template>" URI-encode one resolved string binding
 *   "$workdirKey:<template>" Kimi-v2-compatible opaque workspace key
 *   "$concat:<part>:<part>" concatenate literal parts and resolved bindings
 *   { "$jsonFields": "$op.input" } JSON-encode each field of an object separately.
 *     Optional `rename` and `defaults` maps describe the native field names and missing values.
 *
 * An object field whose template resolves to nothing (an `$op.<field>` the op did not supply) is
 * omitted, exactly as the JSON wire omits it: an op can leave a vendor's optional fields out.
 */

import { createHash } from 'node:crypto';
import { posix, resolve, win32 } from 'node:path';

export interface TemplateContext {
  /** `$<name>.<field>` lookups, e.g. `{ op: {...}, stimulus: {...} }`. */
  scopes?: Record<string, Record<string, unknown>> | undefined;
  /** Whole-string bindings, e.g. `{ $sessionId: '...' }`. */
  bindings?: Record<string, unknown> | undefined;
  /**
   * Per-run uuid memo; callers own its lifetime so names stay stable. Optional
   * for templates that cannot contain `$uuid` — the envelope, for instance,
   * where a per-emission uuid would be meaningless.
   */
  uuids?: Map<string, string> | undefined;
}

function workdirKey(value: string): string {
  const windowsAbsolute = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value);
  const normalized = windowsAbsolute
    ? win32.resolve(value).replaceAll('\\', '/')
    : value.startsWith('/')
      ? posix.resolve(value)
      : resolve(value).replaceAll('\\', '/');
  const base = posix.basename(normalized);
  const slug = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 40)
    .replaceAll(/^-+|-+$/g, '');
  const safeSlug = slug === '' || slug === '.' || slug === '..' ? 'workspace' : slug;
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `wd_${safeSlug}_${hash}`;
}

export function substitute(value: unknown, context: TemplateContext): unknown {
  if (typeof value === 'string') {
    const stringPrefix = '$string:';
    if (value.startsWith(stringPrefix)) {
      const resolved = substitute(value.slice(stringPrefix.length), context);
      if (!['string', 'number', 'boolean'].includes(typeof resolved)) {
        throw new Error(`${stringPrefix} requires a primitive template`);
      }
      return String(resolved);
    }
    const concatPrefix = '$concat:';
    if (value.startsWith(concatPrefix)) {
      return value
        .slice(concatPrefix.length)
        .split(':')
        .map((part) => {
          const resolved = part.startsWith('$') ? substitute(part, context) : part;
          if (!['string', 'number', 'boolean'].includes(typeof resolved)) {
            throw new Error(`${concatPrefix} parts must resolve to primitives`);
          }
          return String(resolved);
        })
        .join('');
    }
    const encodePrefix = '$encodeURIComponent:';
    if (value.startsWith(encodePrefix)) {
      const resolved = substitute(value.slice(encodePrefix.length), context);
      if (typeof resolved !== 'string') {
        throw new Error(`${encodePrefix} requires a string template`);
      }
      return encodeURIComponent(resolved);
    }
    const workdirPrefix = '$workdirKey:';
    if (value.startsWith(workdirPrefix)) {
      const resolved = substitute(value.slice(workdirPrefix.length), context);
      if (typeof resolved !== 'string') throw new Error(`${workdirPrefix} requires a string template`);
      return workdirKey(resolved);
    }
    const nativeIdPrefix = '$nativeId:';
    if (value.startsWith(nativeIdPrefix)) {
      const [prefix, ...nameParts] = value.slice(nativeIdPrefix.length).split(':');
      const name = nameParts.join(':');
      if (!prefix || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(prefix) || !name) {
        throw new Error(`${nativeIdPrefix} requires a safe prefix and a stable name`);
      }
      const memoKey = `native:${prefix}:${name}`;
      let uuid = context.uuids?.get(memoKey);
      if (!uuid) {
        uuid = crypto.randomUUID();
        context.uuids?.set(memoKey, uuid);
      }
      return `${prefix}_${uuid.replaceAll('-', '')}`;
    }
    if (value.startsWith('$uuid')) {
      const name = value.includes(':') ? value.slice(value.indexOf(':') + 1) : value;
      let uuid = context.uuids?.get(name);
      if (!uuid) {
        uuid = crypto.randomUUID();
        context.uuids?.set(name, uuid);
      }
      return uuid;
    }
    if (value === '$now') return new Date().toISOString();
    if (value === '$nowSeconds') return Math.floor(Date.now() / 1_000);
    // Epoch milliseconds, because several codex params are typed as numbers
    // (`startedAtMs`, `completedAtMs`) and an ISO string is off-model there.
    if (value === '$nowMs') return Date.now();
    if (value.startsWith('$') && value.includes('.')) {
      const separator = value.indexOf('.');
      const scopeName = value.slice(1, separator);
      const scope = context.scopes?.[scopeName];
      // An unknown scope is a literal, not an error: a persona may legitimately
      // template a dotted string the imposter does not own.
      if (scope) return scope[value.slice(separator + 1)];
    }
    if (context.bindings && value in context.bindings) return context.bindings[value];
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => substitute(entry, context));
  if (value !== null && typeof value === 'object') {
    if ('$jsonFields' in value) {
      const input = substitute(value.$jsonFields, context);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('$jsonFields requires an object template');
      }
      const { rename = {}, defaults = {} } = value as {
        rename?: Record<string, string>;
        defaults?: Record<string, unknown>;
      };
      const fields = Object.fromEntries(
        Object.entries(input).map(([key, field]) => [Object.hasOwn(rename, key) ? rename[key] : key, field]),
      );
      return Object.fromEntries(
        Object.entries({ ...defaults, ...fields }).map(([key, field]) => [key, JSON.stringify(field)]),
      );
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .map(([key, entry]) => [key, substitute(entry, context)] as const)
        .filter(([, entry]) => entry !== undefined),
    );
  }
  return value;
}
