/**
 * Whether the app-server that answered `initialize` is Codex 0.`minor`.0 or newer, by the version in its `userAgent`
 * (`<client>/0.164.0 (…)`). One that says none has established nothing, so it is not.
 */
export function codexServerAtLeast(initialized: unknown, minor: number): boolean {
  const userAgent = (initialized as { userAgent?: unknown } | null | undefined)?.userAgent;
  const version = typeof userAgent === 'string' ? /\/(\d+)\.(\d+)\.(\d+)\b/u.exec(userAgent) : null;
  return version !== null && (Number(version[1]) > 0 || Number(version[2]) >= minor);
}
