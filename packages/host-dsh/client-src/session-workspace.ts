interface SessionListShape {
  readonly projectionsBySession?: Readonly<
    Record<string, { readonly values?: unknown } | undefined>
  >;
  readonly byId?: Readonly<
    Record<string, { readonly projectionValues?: unknown; readonly cwd?: unknown } | undefined>
  >;
}

function projectedWorkingDirectory(values: unknown): string | undefined {
  if (!values || typeof values !== 'object') return undefined;
  const value = Reflect.get(values, 'workingDirectory');
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Read the current DSH session's own workspace. Unlike the host-side
 * working-directory fallback, this never substitutes a process default.
 * Mirrors DSH's client session-directory projection using only the standard
 * useSessions snapshot, without importing a Harness Client package.
 */
export function selectDshSessionWorkspace(
  sessions: unknown,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId || !sessions || typeof sessions !== 'object') return undefined;
  const state = sessions as SessionListShape;
  const byId = state.byId?.[sessionId];
  return (
    projectedWorkingDirectory(state.projectionsBySession?.[sessionId]?.values) ??
    projectedWorkingDirectory(byId?.projectionValues) ??
    (typeof byId?.cwd === 'string' && byId.cwd.trim() ? byId.cwd : undefined)
  );
}
