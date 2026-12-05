import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  isChooserGuardRequest,
  PERMISSION_TIERS,
  tierRank,
} from '../../core/src/pure/contracts.js';
import type {
  ChoiceProvenance,
  ElicitationAnswerValue,
  ElicitationSchemaField,
  PendingActionRequest,
  PendingActionResolution,
  PermissionTier,
  ReadTranscriptResult,
  SessionEvent,
  TranscriptTurnRecord,
} from '../../core/src/types.js';
import { SafeMarkdown, type MarkdownLinkHandlers } from './markdown.js';

export { PERMISSION_TIERS as TIER_ORDER, tierRank };

export function formatSessionStateLabel(state: string | undefined): string {
  switch (state) {
    case 'starting':
      return 'Starting';
    case 'running':
      return 'Running';
    case 'requires_action':
      return 'Action Required';
    case 'idle':
      return 'Idle';
    case 'completed':
      return 'Completed';
    case 'closing':
      return 'Closing';
    case 'closed':
      return 'Closed';
    case 'failed':
      return 'Failed';
    default:
      return state ?? 'Unknown';
  }
}

export function formatProvenanceLabel(prov: ChoiceProvenance | undefined): string {
  switch (prov) {
    case 'review-enforced':
      return 'Review (Read-only)';
    case 'explicit':
      return 'Call Override';
    case 'conversation':
      return 'Conversation';
    case 'workspace':
      return 'Workspace';
    case 'plugin':
      return 'Plugin';
    case 'global-target':
      return 'Target Default';
    case 'global':
      return 'Global';
    case 'built-in':
      return 'Built-in';
    default:
      return '';
  }
}

export function formatCatalogOriginLabel(origin: string | undefined): string {
  switch (origin) {
    case 'live-session':
      return 'Live Session';
    case 'probed':
      return 'Probed';
    case 'cached':
      return 'Cached';
    default:
      return 'Not Probed Yet';
  }
}

export function formatTierTitle(
  tier: PermissionTier,
  driver?: string,
  targetId?: string,
): string {
  const isOpencode = targetId === 'opencode';
  const isDsh = targetId === 'dsh';
  const isCodex = driver === 'codex';

  switch (tier) {
    case 'read-only':
      return isOpencode ? 'Read-only (Plan)' : 'Read-only';
    case 'workspace-write':
      return isOpencode ? 'Workspace Write (Build/Ask)' : 'Workspace Write';
    case 'auto-review':
      if (isCodex) return 'Auto-Review (Guardian)';
      if (isOpencode || isDsh) return 'Auto-Review (Static Ask)';
      return 'Auto-Review';
    case 'full-access':
      return 'Full Access';
  }
}

export function formatTierDescription(
  tier: PermissionTier,
  driver?: string,
  targetId?: string,
): string {
  switch (tier) {
    case 'read-only':
      return 'Inspect files and plan only; blocks edits and shell mutations.';
    case 'workspace-write':
      return 'Read/edit inside workspace; prompts before shell commands or outside writes.';
    case 'auto-review':
      return driver === 'codex'
        ? 'Codex Guardian reviews sandboxed actions automatically.'
        : targetId === 'opencode' || targetId === 'dsh'
          ? 'Uses target workspace-ask isolation bucket (no native Guardian).'
          : 'Auto-accepts workspace edits; prompts on higher-risk actions.';
    case 'full-access':
      return 'Unrestricted command and filesystem execution (MCP elicitations still prompt).';
  }
}

export function mergeTranscriptSnapshot(
  prev: ReadTranscriptResult | undefined,
  next: ReadTranscriptResult,
  maxEvents = 1_200,
): ReadTranscriptResult {
  if (!prev || next.status === 'expired') {
    return next;
  }
  const sameSession =
    !prev.session?.sessionId ||
    !next.session?.sessionId ||
    prev.session.sessionId === next.session.sessionId;
  if (!sameSession) {
    return next;
  }

  let mergedTurns: readonly TranscriptTurnRecord[];
  if (next.turnsOmitted) {
    mergedTurns = prev.turns;
  } else {
    const prevByTurnId = new Map<string, TranscriptTurnRecord>();
    for (const t of prev.turns) prevByTurnId.set(t.turnId, t);
    mergedTurns = next.turns.map((t) => {
      if (t.outputText !== undefined) return t;
      const old = prevByTurnId.get(t.turnId);
      if (old?.outputText !== undefined) {
        return {
          ...t,
          outputText: old.outputText,
          ...(old.outputTruncated !== undefined ? { outputTruncated: old.outputTruncated } : {}),
        };
      }
      return t;
    });
  }

  const bySeq = new Map<number, SessionEvent>();
  for (const e of prev.events) bySeq.set(e.seq, e);
  for (const e of next.events) bySeq.set(e.seq, e);
  return {
    ...next,
    turns: mergedTurns,
    events: [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-maxEvents),
  };
}

export const DEFAULT_NOTICE_AUTO_DISMISS_MS = 3_000;

export interface AutoDismissNotice {
  readonly id: number;
  readonly message: string;
}

export function AutoDismissNoticeBanner({
  notice,
  onDismiss,
  autoDismissMs = DEFAULT_NOTICE_AUTO_DISMISS_MS,
}: {
  readonly notice: AutoDismissNotice | undefined;
  readonly onDismiss: (noticeId?: number) => void;
  readonly autoDismissMs?: number;
}) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!notice || autoDismissMs <= 0) return;
    const activeId = notice.id;
    const timer = setTimeout(() => {
      onDismissRef.current(activeId);
    }, autoDismissMs);
    return () => clearTimeout(timer);
  }, [notice?.id, autoDismissMs]);

  if (!notice) return null;

  return (
    <div class="banner banner-info" role="status" aria-live="polite">
      <div class="row-between">
        <span>{notice.message}</span>
        <button type="button" class="btn btn-ghost" onClick={() => onDismiss(notice.id)}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

export function PermissionTierGrid({
  selectedTier,
  ceiling,
  driver,
  targetId,
  disabled,
  onSelect,
}: {
  readonly selectedTier: PermissionTier;
  readonly ceiling?: PermissionTier;
  readonly driver?: string;
  readonly targetId?: string;
  readonly disabled?: boolean;
  readonly onSelect: (tier: PermissionTier) => void;
}) {
  return (
    <div class="tier-grid">
      {PERMISSION_TIERS.map((tier) => {
        const aboveCeiling = ceiling !== undefined && tierRank(tier) > tierRank(ceiling);
        const isSelected = selectedTier === tier;
        return (
          <button
            key={tier}
            type="button"
            aria-pressed={isSelected}
            class={`tier-card${isSelected ? ' selected' : ''}`}
            disabled={Boolean(disabled) || aboveCeiling}
            title={
              aboveCeiling
                ? `Disabled: exceeds maxPermissionTier="${ceiling}"`
                : formatTierDescription(tier, driver, targetId)
            }
            onClick={() => onSelect(tier)}
          >
            <span class="tier-title">{formatTierTitle(tier, driver, targetId)}</span>
            <span class="tier-desc">
              {aboveCeiling
                ? `Locked by ceiling (${formatTierTitle(ceiling!, driver, targetId)})`
                : formatTierDescription(tier, driver, targetId)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function ElapsedTimer({
  startedAt,
  completedAt,
  active,
}: {
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly active: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || !startedAt) return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [active, startedAt]);

  if (!startedAt) return null;
  const end = completedAt ?? (active ? now : startedAt);
  const secs = Math.max(0, Math.floor((end - startedAt) / 1_000));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return <span class="pill">{mins > 0 ? `${mins}m ${rem}s` : `${rem}s`}</span>;
}

function fallbackFieldsFromSummaryLines(lines: readonly string[]): ElicitationSchemaField[] {
  return lines.map((line, idx): ElicitationSchemaField => {
    const headMatch = /^field \[([^\]]+)\] \((.+)\)(?::\s*(.*))?$/.exec(line);
    const id = headMatch?.[1] ?? `field_${idx + 1}`;
    const metaPart = headMatch?.[2] ?? '';
    const desc = headMatch?.[3]?.trim();
    const type: ElicitationSchemaField['type'] = /\bboolean\b/.test(metaPart)
      ? 'boolean'
      : /\binteger\b/.test(metaPart)
        ? 'integer'
        : /\bnumber\b/.test(metaPart)
          ? 'number'
          : /\bstring\[\]/.test(metaPart)
            ? 'string_array'
            : 'string';
    return {
      id,
      type,
      required: /\brequired\b/.test(metaPart),
      ...(desc ? { description: desc } : {}),
    };
  });
}

function buildInitialActionAnswers(
  req: PendingActionRequest,
): Record<string, ElicitationAnswerValue> {
  const init: Record<string, ElicitationAnswerValue> = {};
  const fields: readonly ElicitationSchemaField[] =
    req.schemaFields && req.schemaFields.length > 0
      ? req.schemaFields
      : req.schemaSummary && req.schemaSummary.length > 0
        ? fallbackFieldsFromSummaryLines(req.schemaSummary)
        : [];
  for (const f of fields) {
    if (f.defaultValue !== undefined) {
      init[f.id] = f.defaultValue;
    } else if (f.type === 'boolean') {
      init[f.id] = false;
    }
  }
  return init;
}

export function PendingActionForm({
  req,
  busy,
  onResolve,
}: {
  readonly req: PendingActionRequest;
  readonly busy: boolean;
  readonly onResolve: (requestId: string, resolution: PendingActionResolution) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, ElicitationAnswerValue>>(() =>
    buildInitialActionAnswers(req),
  );
  const prevReqIdRef = useRef(req.requestId);

  useEffect(() => {
    if (prevReqIdRef.current !== req.requestId) {
      prevReqIdRef.current = req.requestId;
      setAnswers(buildInitialActionAnswers(req));
    }
  }, [req.requestId]);

  const options = req.options ?? [];
  const questions = req.questions ?? [];
  const schemaFields: readonly ElicitationSchemaField[] =
    req.schemaFields && req.schemaFields.length > 0
      ? req.schemaFields
      : req.schemaSummary && req.schemaSummary.length > 0
        ? fallbackFieldsFromSummaryLines(req.schemaSummary)
        : [];
  const isChooser = isChooserGuardRequest(req);

  const kindLabel =
    req.kind === 'permission'
      ? 'Permission'
      : req.kind === 'user_input'
        ? 'Question'
        : 'Input Request';

  return (
    <div class="banner banner-warn" role="region" aria-label="Action required">
      <div class="row-between">
        <strong style={{ fontSize: '12.5px' }}>{req.title}</strong>
        <span class="pill pill-warn">{kindLabel}</span>
      </div>

      {req.locations && req.locations.length > 0 ? (
        <div style={{ fontSize: '11.5px', fontFamily: 'var(--mono)', color: 'var(--fg-2)' }}>
          {req.locations.join(', ')}
        </div>
      ) : null}

      {req.detailsPreview ? (
        <details class="trace-fold">
          <summary>Inspect request details</summary>
          <div class="trace-body">{req.detailsPreview}</div>
        </details>
      ) : null}

      {req.kind === 'permission' ? (
        <div class="row-inline">
          {options.length > 0 ? (
            options.map((opt) => {
              const btnClass =
                opt.kind === 'reject_once' || opt.kind === 'reject_always'
                  ? 'btn btn-danger'
                  : opt.kind === 'allow_once' || opt.kind === 'choice'
                    ? 'btn btn-ok'
                    : 'btn';
              return (
                <button
                  key={opt.optionId}
                  type="button"
                  class={btnClass}
                  disabled={busy}
                  onClick={() =>
                    onResolve(req.requestId, { outcome: 'selected', optionId: opt.optionId })
                  }
                >
                  {opt.label}
                </button>
              );
            })
          ) : !isChooser ? (
            <>
              <button
                type="button"
                class="btn btn-ok"
                disabled={busy}
                onClick={() => onResolve(req.requestId, { outcome: 'approved' })}
              >
                Allow once
              </button>
              {req.scopeKey && req.operation !== 'delete' ? (
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() =>
                    onResolve(req.requestId, { outcome: 'approved', rememberForSession: true })
                  }
                >
                  Remember for session
                </button>
              ) : null}
              <button
                type="button"
                class="btn btn-danger"
                disabled={busy}
                onClick={() => onResolve(req.requestId, { outcome: 'denied' })}
              >
                Deny
              </button>
            </>
          ) : null}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {questions.map((q) => {
            const qInputId = `q-${req.requestId}-${q.id}`;
            return (
              <div key={q.id} class="field-group">
                <label class="field-label" htmlFor={qInputId}>
                  {q.question}
                </label>
                {q.options && q.options.length > 0 ? (
                  <div class="row-inline">
                    {q.options.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        aria-pressed={answers[q.id] === opt.label}
                        class={answers[q.id] === opt.label ? 'btn btn-primary' : 'btn'}
                        disabled={busy}
                        onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt.label }))}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                ) : null}
                <input
                  id={qInputId}
                  type="text"
                  class="input-ctrl"
                  placeholder="Type answer..."
                  value={typeof answers[q.id] === 'string' ? (answers[q.id] as string) : ''}
                  onInput={(e) =>
                    setAnswers((prev) => ({
                      ...prev,
                      [q.id]: (e.currentTarget as HTMLInputElement).value,
                    }))
                  }
                />
              </div>
            );
          })}

          {questions.length === 0 && schemaFields.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {schemaFields.map((field) => {
                const { id: fieldId, type: fieldType, enumValues, itemEnumValues } = field;
                const baseLabel = field.title
                  ? `${fieldId} — ${field.title}`
                  : field.description
                    ? `${fieldId} — ${field.description}`
                    : fieldId;
                const label = field.required ? `${baseLabel} *` : baseLabel;
                const ctrlId = `f-${req.requestId}-${fieldId}`;

                if (fieldType === 'boolean') {
                  const checked = answers[fieldId] === true;
                  return (
                    <label key={fieldId} class="row-inline" style={{ cursor: 'pointer' }}>
                      <input
                        id={ctrlId}
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={(e) =>
                          setAnswers((prev) => ({
                            ...prev,
                            [fieldId]: (e.currentTarget as HTMLInputElement).checked,
                          }))
                        }
                      />
                      <span class="field-label">{label}</span>
                    </label>
                  );
                }

                if (fieldType === 'number' || fieldType === 'integer') {
                  const numVal = answers[fieldId];
                  return (
                    <div key={fieldId} class="field-group">
                      <label class="field-label" htmlFor={ctrlId}>
                        {label}
                      </label>
                      <input
                        id={ctrlId}
                        type="number"
                        step={fieldType === 'integer' ? '1' : 'any'}
                        class="input-ctrl"
                        value={typeof numVal === 'number' ? String(numVal) : ''}
                        onInput={(e) => {
                          const raw = (e.currentTarget as HTMLInputElement).value;
                          const parsedNum =
                            fieldType === 'integer' ? parseInt(raw, 10) : Number(raw);
                          setAnswers((prev) => {
                            const next = { ...prev };
                            if (raw.trim() === '' || Number.isNaN(parsedNum)) {
                              delete next[fieldId];
                            } else {
                              next[fieldId] = parsedNum;
                            }
                            return next;
                          });
                        }}
                      />
                    </div>
                  );
                }

                if (fieldType === 'string_array') {
                  const currentArr = Array.isArray(answers[fieldId])
                    ? (answers[fieldId] as readonly string[])
                    : [];
                  if (itemEnumValues && itemEnumValues.length > 0) {
                    return (
                      <div key={fieldId} class="field-group">
                        <span class="field-label">{label}</span>
                        <div class="row-inline">
                          {itemEnumValues.map((choice) => {
                            const active = currentArr.includes(choice);
                            return (
                              <button
                                key={choice}
                                type="button"
                                aria-pressed={active}
                                class={active ? 'btn btn-primary' : 'btn'}
                                disabled={busy}
                                onClick={() =>
                                  setAnswers((prev) => {
                                    const nextSet = new Set(currentArr);
                                    if (nextSet.has(choice)) nextSet.delete(choice);
                                    else nextSet.add(choice);
                                    return { ...prev, [fieldId]: [...nextSet] };
                                  })
                                }
                              >
                                {choice}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={fieldId} class="field-group">
                      <label class="field-label" htmlFor={ctrlId}>
                        {label} (comma-separated)
                      </label>
                      <input
                        id={ctrlId}
                        type="text"
                        class="input-ctrl"
                        value={currentArr.join(', ')}
                        onInput={(e) => {
                          const parts = (e.currentTarget as HTMLInputElement).value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean);
                          setAnswers((prev) => ({ ...prev, [fieldId]: parts }));
                        }}
                      />
                    </div>
                  );
                }

                if (enumValues && enumValues.length > 0) {
                  return (
                    <div key={fieldId} class="field-group">
                      <label class="field-label" htmlFor={ctrlId}>
                        {label}
                      </label>
                      <select
                        id={ctrlId}
                        class="input-ctrl"
                        value={
                          typeof answers[fieldId] === 'string' ? (answers[fieldId] as string) : ''
                        }
                        disabled={busy}
                        onChange={(e) =>
                          setAnswers((prev) => ({
                            ...prev,
                            [fieldId]: (e.currentTarget as HTMLSelectElement).value,
                          }))
                        }
                      >
                        <option value="">Select an option...</option>
                        {enumValues.map((ev) => (
                          <option key={ev} value={ev}>
                            {ev}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                }

                return (
                  <div key={fieldId} class="field-group">
                    <label class="field-label" htmlFor={ctrlId}>
                      {label}
                    </label>
                    <input
                      id={ctrlId}
                      type="text"
                      class="input-ctrl"
                      value={
                        typeof answers[fieldId] === 'string' ? (answers[fieldId] as string) : ''
                      }
                      onInput={(e) =>
                        setAnswers((prev) => ({
                          ...prev,
                          [fieldId]: (e.currentTarget as HTMLInputElement).value,
                        }))
                      }
                    />
                  </div>
                );
              })}
            </div>
          ) : null}

          <div class="row-inline">
            <button
              type="button"
              class="btn btn-primary"
              disabled={busy}
              onClick={() => onResolve(req.requestId, { outcome: 'answers', answers })}
            >
              Submit Answer
            </button>
            <button
              type="button"
              class="btn btn-danger"
              disabled={busy}
              onClick={() => onResolve(req.requestId, { outcome: 'cancelled' })}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function originLabel(origin?: 'parent' | 'worker' | 'user_resume'): string {
  if (origin === 'worker') return 'Worker Prompt';
  if (origin === 'user_resume') return 'User Follow-up';
  return 'Parent Prompt';
}

export function TranscriptStreamView({
  transcript,
  busyAction,
  canSendHostMessage,
  onRespond,
  onNotifyWake,
  onLoadTurnOutput,
  loadingTurnIds,
  linkHandlers,
  focusReturnRef,
}: {
  readonly transcript: ReadTranscriptResult;
  readonly busyAction: boolean;
  readonly canSendHostMessage: boolean;
  readonly onRespond: (requestId: string, resolution: PendingActionResolution) => void;
  readonly onNotifyWake?: () => void;
  readonly onLoadTurnOutput?: (turnId: string, currentOffset: number) => void;
  readonly loadingTurnIds?: ReadonlySet<string>;
  readonly linkHandlers?: MarkdownLinkHandlers;
  readonly focusReturnRef?: RefObject<HTMLElement | null>;
}) {
  const [prevPendingCount, setPrevPendingCount] = useState(transcript.pendingRequests.length);

  useEffect(() => {
    if (prevPendingCount > 0 && transcript.pendingRequests.length === 0) {
      focusReturnRef?.current?.focus?.();
    }
    setPrevPendingCount(transcript.pendingRequests.length);
  }, [transcript.pendingRequests.length, prevPendingCount, focusReturnRef]);

  if (transcript.status === 'expired') {
    return (
      <div class="banner banner-err" role="status" aria-live="polite">
        <strong>Transcript Expired</strong>
        <span>
          This subagent session was closed and pruned after the retention window (24h / 64 closed
          sessions).
        </span>
      </div>
    );
  }

  const turnEvents = new Map<string, SessionEvent[]>();
  const orphanEvents: SessionEvent[] = [];
  let currentTurnBucket = transcript.turns[0]?.turnId;

  for (const ev of transcript.events) {
    if (ev.payload.type === 'turn_started') {
      currentTurnBucket = ev.payload.turnId;
    }
    if (currentTurnBucket) {
      const list = turnEvents.get(currentTurnBucket) ?? [];
      list.push(ev);
      turnEvents.set(currentTurnBucket, list);
    } else {
      orphanEvents.push(ev);
    }
  }

  const renderEventRow = (ev: SessionEvent) => {
    const p = ev.payload;
    switch (p.type) {
      case 'gap':
        return (
          <div key={`ev-${ev.seq}`} class="gap-marker">
            [{p.omittedEvents} intermediate event(s) omitted due to ring budget before #{p.beforeSeq}]
          </div>
        );
      case 'thought_delta':
        return (
          <details key={`ev-${ev.seq}`} class="trace-fold">
            <summary>Reasoning trace</summary>
            <div class="trace-body" aria-live="off">
              {p.text}
            </div>
          </details>
        );
      case 'tool_call': {
        const badgeClass =
          p.status === 'failed'
            ? 'pill pill-err'
            : p.status === 'completed'
              ? 'pill pill-ok'
              : 'pill pill-info';
        const statusText =
          p.status === 'in_progress'
            ? 'Running'
            : p.status === 'completed'
              ? 'Done'
              : p.status === 'failed'
                ? 'Failed'
                : 'Pending';
        const summaryLabel = `${p.kind === 'edit' ? 'Edited' : 'Ran'} ${p.title}`;
        const hasDetails =
          (p.locations && p.locations.length > 0) ||
          (p.outputDelta && p.outputDelta.trim().length > 0);
        if (!hasDetails) {
          return (
            <div key={`ev-${ev.seq}`} class="row-between" style={{ padding: '3px 6px' }}>
              <span style={{ fontFamily: 'var(--mono)', fontSize: '12px' }}>{summaryLabel}</span>
              <span class={badgeClass}>{statusText}</span>
            </div>
          );
        }
        return (
          <details key={`ev-${ev.seq}`} class="trace-fold">
            <summary>
              {summaryLabel} <span class={badgeClass}>{statusText}</span>
            </summary>
            <div class="trace-body" aria-live="off">
              {p.locations && p.locations.length > 0
                ? `Paths: ${p.locations.join(', ')}\n`
                : ''}
              {p.outputDelta ?? ''}
            </div>
          </details>
        );
      }
      case 'plan_updated':
        return (
          <div key={`ev-${ev.seq}`} class="trace-fold">
            <div style={{ fontSize: '11.5px', fontWeight: 600, marginBottom: '4px' }}>
              Subagent Plan
            </div>
            {p.entries.map((e, idx) => (
              <div key={idx} style={{ fontSize: '12px', color: 'var(--fg-2)' }}>
                [{e.status}] {e.content}
              </div>
            ))}
          </div>
        );
      case 'steer_injected':
        return (
          <div key={`ev-${ev.seq}`} class="banner banner-info">
            <span style={{ fontSize: '11.5px', fontWeight: 600 }}>
              {p.origin === 'ui' ? 'User Steer Injected' : 'Parent Steer Injected'}
            </span>
            <span>{p.messagePreview}</span>
          </div>
        );
      case 'action_revoked':
        return (
          <div key={`ev-${ev.seq}`} class="gap-marker">
            Request {p.requestId.slice(0, 8)} settled externally ({p.reason})
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div role="status" aria-live="polite" style={{ display: 'contents' }}>
        {transcript.status === 'retained' ? (
          <div class="pill">Retained Transcript (Subprocess Closed)</div>
        ) : null}
        {transcript.needsConversationWake && canSendHostMessage && onNotifyWake ? (
          <div class="banner banner-info">
            <div class="row-between">
              <span>
                Background subagent turn finished after your approval. Notify the conversation so
                the waiting worker can collect the final answer.
              </span>
              <button type="button" class="btn btn-primary" onClick={onNotifyWake}>
                Turn finished — Notify conversation
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {transcript.gapBeforeSeq ? (
        <div class="gap-marker">
          [Earlier streaming events before #{transcript.gapBeforeSeq} were compacted]
        </div>
      ) : null}

      {orphanEvents.map(renderEventRow)}

      {transcript.turns.map((turn) => {
        const evs = turnEvents.get(turn.turnId) ?? [];
        const streamedDraft = evs
          .filter(
            (e): e is SessionEvent & { payload: { type: 'text_delta'; text: string } } =>
              e.payload.type === 'text_delta',
          )
          .map((e) => e.payload.text)
          .join('');
        const answerText = turn.outputText !== undefined ? turn.outputText : streamedDraft;

        return (
          <section key={turn.turnId} class="turn-block">
            <div class="row-between">
              <div class="row-inline">
                <span class="pill pill-info">{originLabel(turn.origin)}</span>
                <span style={{ fontSize: '11.5px', color: 'var(--fg-3)' }}>{turn.turnId}</span>
                {turn.model ? <span class="pill">{turn.model}</span> : null}
                {turn.effort ? <span class="pill">{turn.effort}</span> : null}
                <span class="pill">{formatTierTitle(turn.permissionTier)}</span>
              </div>
              <ElapsedTimer
                startedAt={turn.startedAt}
                completedAt={turn.completedAt}
                active={!turn.completedAt}
              />
            </div>

            <details class="trace-fold">
              <summary>
                {turn.promptText.slice(0, 110)}
                {turn.promptText.length > 110 ? '...' : ''}
              </summary>
              <div class="trace-body">{turn.promptText}</div>
            </details>

            {evs.map(renderEventRow)}

            {turn.diagnostic ? <div class="banner banner-err">{turn.diagnostic}</div> : null}

            {answerText ? (
              <div aria-live="off">
                <SafeMarkdown text={answerText} handlers={linkHandlers} />
                {turn.outputTruncated &&
                onLoadTurnOutput &&
                (turn.outputTotalChars ?? 0) > answerText.length ? (
                  <div style={{ marginTop: '6px' }}>
                    <button
                      type="button"
                      class="btn"
                      disabled={Boolean(loadingTurnIds?.has(turn.turnId))}
                      onClick={() => onLoadTurnOutput(turn.turnId, answerText.length)}
                    >
                      {loadingTurnIds?.has(turn.turnId)
                        ? 'Loading...'
                        : `Load more output (${answerText.length} / ${turn.outputTotalChars} chars)`}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : turn.completedAt && (turn.outputTotalChars ?? 0) > 0 && onLoadTurnOutput ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {turn.outputPreview ? (
                  <div style={{ fontSize: '12px', color: 'var(--fg-2)' }}>{turn.outputPreview}</div>
                ) : null}
                <div>
                  <button
                    type="button"
                    class="btn"
                    disabled={Boolean(loadingTurnIds?.has(turn.turnId))}
                    onClick={() => onLoadTurnOutput(turn.turnId, 0)}
                  >
                    {loadingTurnIds?.has(turn.turnId)
                      ? 'Loading...'
                      : `Load turn response (${turn.outputTotalChars} chars)`}
                  </button>
                </div>
              </div>
            ) : !turn.completedAt ? (
              <div style={{ fontSize: '12px', color: 'var(--fg-3)' }}>Working...</div>
            ) : null}
          </section>
        );
      })}

      {transcript.pendingRequests.map((req) => (
        <PendingActionForm
          key={req.requestId}
          req={req}
          busy={busyAction}
          onResolve={onRespond}
        />
      ))}
    </div>
  );
}
