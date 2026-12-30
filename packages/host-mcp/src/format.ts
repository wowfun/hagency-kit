import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  extractElicitationSchemaLines,
  isChooserGuardRequest,
  type NativeSessionListPage,
  type PeekSessionResult,
  type PendingActionRequest,
  type SessionSummary,
  type TargetDescriptor,
  type WaitSnapshot,
} from '@hagency/extra-core';

export function resolveBundledDaemonEntryScript(callerDir: string): string {
  const sibling = join(callerDir, 'daemon-main.js');
  return existsSync(sibling) ? sibling : resolve(callerDir, '..', 'dist', 'daemon-main.js');
}

const MAX_DETAILS_RENDER_CHARS = 4_096;

function respondHintForKind(req: PendingActionRequest): string {
  if (req.kind === 'permission') {
    if (isChooserGuardRequest(req)) {
      return 'respond hint: pass decision="selected" with an explicit optionId, or decision="denied".';
    }
    if (req.options && req.options.length > 0) {
      const hasAllowOnce = req.options.some((o) => o.kind === 'allow_once');
      return hasAllowOnce
        ? 'respond hint: pass decision="selected" with optionId, or decision="approved" / "denied".'
        : 'respond hint: pass decision="selected" with an explicit optionId (no allow_once option is offered), or decision="denied".';
    }
    return 'respond hint: pass decision="approved" (optional rememberForSession=true) or decision="denied".';
  }
  return 'respond hint: pass decision="answers" with answers={ "<id>": value }, decision="denied", or decision="cancelled".';
}

export function renderPendingRequestBlock(req: PendingActionRequest): string[] {
  const lines: string[] = [
    `requestId: ${req.requestId}`,
    `kind: ${req.kind}`,
    `title: ${req.title}`,
  ];
  if (req.toolKind) {
    lines.push(`toolKind: ${req.toolKind}`);
  }
  if (req.requiresExplicitSelection) {
    lines.push('requiresExplicitSelection: true');
  }
  if (req.locations && req.locations.length > 0) {
    lines.push(`locations: ${req.locations.join(', ')}`);
  }
  if (req.options && req.options.length > 0) {
    lines.push(
      `options: ${req.options
        .map((o) => `${o.optionId} (${o.label} [${o.kind}])`)
        .join(' | ')}`,
    );
  }
  if (req.questions && req.questions.length > 0) {
    for (const q of req.questions) {
      const secretBadge = q.isSecret ? ' [SECRET - DO NOT SEND SECRET VALUES IN CHAT]' : '';
      lines.push(`question [${q.id}]${secretBadge}: ${q.question}`);
      if (q.options && q.options.length > 0) {
        lines.push(`  choices: ${q.options.map((c) => c.label).join(', ')}`);
      }
    }
  }

  const schemaFieldLines =
    req.schemaSummary && req.schemaSummary.length > 0
      ? req.schemaSummary
      : extractElicitationSchemaLines(req.details);
  if (schemaFieldLines.length > 0) {
    lines.push(...schemaFieldLines);
  }

  if (req.detailsPreview !== undefined && req.detailsPreview.length > 0) {
    const truncSuffix = req.detailsTruncated
      ? `\n... (truncated at ${req.detailsPreview.length}/${req.detailsTotalChars ?? req.detailsPreview.length} chars — call inspect(action="request", sessionId="${req.sessionId}", requestId="${req.requestId}", offset=${req.detailsPreview.length}, limit=16384) to inspect more)`
      : '';
    lines.push(`details: ${req.detailsPreview}${truncSuffix}`);
  } else if (req.details && Object.keys(req.details).length > 0) {
    try {
      const json = JSON.stringify(req.details, null, 2);
      const bounded =
        json.length <= MAX_DETAILS_RENDER_CHARS
          ? json
          : `${json.slice(0, MAX_DETAILS_RENDER_CHARS)}\n... (truncated)`;
      lines.push(`details: ${bounded}`);
    } catch {}
  }
  lines.push(respondHintForKind(req));
  return lines;
}

export function formatSnapshotText(
  snapshot: WaitSnapshot,
  options?: { readonly compactRunning?: boolean; readonly omitOutputBody?: boolean; readonly omitAgyRouting?: boolean },
): string {
  const runtimeLabel = snapshot.session.resolvedRuntime ?? 'pending';
  const agentId = snapshot.session.agentId ?? snapshot.session.targetId;
  if (options?.compactRunning && snapshot.status === 'running') {
    return [
      `status: running`,
      `sessionId: ${snapshot.session.sessionId}`,
      ...(!options?.omitAgyRouting && snapshot.waitToken ? [`waitToken: ${snapshot.waitToken}`] : []),
      `${snapshot.turnId ? `turnId: ${snapshot.turnId} ` : ''}(agent: ${agentId}, runtime: ${runtimeLabel}, cursor: ${snapshot.cursor})`,
    ].join('\n');
  }
  const lines: string[] = [
    `status: ${snapshot.status}`,
    `sessionId: ${snapshot.session.sessionId}`,
    ...(!options?.omitAgyRouting && snapshot.status === 'running' && snapshot.waitToken
      ? [`waitToken: ${snapshot.waitToken}`]
      : []),
    ...(snapshot.session.name ? [`name: ${snapshot.session.name}`] : []),
    ...(snapshot.turnId ? [`turnId: ${snapshot.turnId}`] : []),
    `sessionState: ${snapshot.session.state} (canSend: ${snapshot.session.canSend})`,
    ...(snapshot.session.nativeSessionId
      ? [`nativeSessionId: ${snapshot.session.nativeSessionId}`]
      : []),
    ...(snapshot.session.label ? [`label: ${snapshot.session.label}`] : []),
    ...(snapshot.session.title ? [`title: ${snapshot.session.title}`] : []),
    ...(!options?.omitAgyRouting && snapshot.session.transcriptFileUri
      ? [`transcriptFileUri: ${snapshot.session.transcriptFileUri}`]
      : []),
    `agent: ${agentId} (driver: ${snapshot.session.driver}, runtime: ${runtimeLabel}, permissionTier: ${snapshot.session.permissionTier}${
      snapshot.session.reviewLocked ? ', reviewLocked: true' : ''
    }${snapshot.session.model ? `, model: ${snapshot.session.model}` : ''}${
      snapshot.session.effort ? `, effort: ${snapshot.session.effort}` : ''
    })`,
    `cursor: ${snapshot.cursor}`,
  ];

  if (snapshot.alreadyResolved) {
    lines.push('alreadyResolved: true');
  }
  if (snapshot.stopReason) {
    lines.push(`stopReason: ${snapshot.stopReason}`);
  }
  if (snapshot.deliveryUncertain) {
    lines.push('deliveryUncertain: true');
  }
  if (snapshot.autoDeniedCount && snapshot.autoDeniedCount > 0) {
    lines.push(
      `autoDeniedRequests: ${snapshot.autoDeniedCount} (requests were auto-declined under onApprovalRequest="deny")`,
    );
  }
  if (snapshot.diagnostic) {
    lines.push(`diagnostic: ${snapshot.diagnostic}`);
  }

  const pendingList = snapshot.pendingRequests ?? [];
  const omittedPending = snapshot.omittedPendingRequests ?? [];
  const totalOmitted = snapshot.omittedPendingTotalCount ?? omittedPending.length;
  const totalPendingCount = pendingList.length + totalOmitted;

  if (snapshot.status === 'requires_action' && totalPendingCount > 0) {
    lines.push('');
    lines.push(
      `=== ACTION REQUIRED (${totalPendingCount} pending request${
        totalPendingCount > 1 ? 's' : ''
      }) ===`,
    );
    for (let i = 0; i < pendingList.length; i++) {
      if (i > 0) lines.push('---');
      lines.push(...renderPendingRequestBlock(pendingList[i]!));
    }
    if (omittedPending.length > 0 || totalOmitted > 0) {
      lines.push('---');
      lines.push(`Additional pending requests (${totalOmitted}):`);
      for (const om of omittedPending) {
        lines.push(`- ${om.requestId} [${om.kind}]: ${om.title}`);
      }
      if (totalOmitted > omittedPending.length) {
        lines.push(`... and ${totalOmitted - omittedPending.length} more pending request(s).`);
      }
    }
    if (totalPendingCount > 1) {
      lines.push(
        'batch hint: pass requestIds=["<id1>", "<id2>", ...] with decision="approved" | "denied" | "cancelled" for compatible one-shot permission prompts.',
      );
    }
  }

  if (snapshot.status === 'running') {
    lines.push('');
    lines.push(
      snapshot.session.role === 'side_chat'
        ? 'Turn is running in the session pool. Use /wait to observe settlement, /steer <text> to inject guidance, or /cancel to interrupt.'
        : 'Turn is actively running in the session pool. Call `wait` to continue waiting for settlement or `requires_action`, `steer` to inject mid-turn guidance, or `cancel` to stop.',
    );
  } else if (
    !options?.omitOutputBody &&
    snapshot.output !== undefined &&
    snapshot.output.length > 0
  ) {
    lines.push('');
    lines.push(
      snapshot.session.role === 'side_chat'
        ? '=== EXTRA AGENT OUTPUT ==='
        : '=== SUBAGENT OUTPUT ===',
    );
    lines.push(snapshot.output);
    if (snapshot.outputTruncated) {
      const turnParam = snapshot.turnId ? `, turnId="${snapshot.turnId}"` : '';
      lines.push('');
      lines.push(
        `[Output paged at ${snapshot.outputReturnedChars}/${snapshot.outputTotalChars} chars — call inspect(action="output", sessionId="${snapshot.session.sessionId}"${turnParam}, offset=${snapshot.outputReturnedChars}, limit=200000) to read the next page.]`,
      );
    }
  }

  return lines.join('\n');
}

export function formatAgentsText(agents: readonly TargetDescriptor[]): string {
  if (agents.length === 0) return 'No extra agents discovered.';
  return agents
    .map((t) => {
      const flags = [
        t.available ? 'available' : 'unavailable',
        `driver=${t.driver}`,
        `runtime=${t.runtime}`,
        ...(t.isDefault ? ['default'] : []),
      ].join(', ');
      const ver = t.version ? ` (${t.version})` : '';
      const bin = t.binaryPath ? ` -> ${t.binaryPath}` : '';
      const home = t.homeDir ? ` [home=${t.homeDir}]` : '';
      const notes = t.notes ? ` — ${t.notes}` : '';
      return `- ${t.id} [${flags}]${ver}${bin}${home}${notes}`;
    })
    .join('\n');
}

export function formatSessionsText(sessions: readonly SessionSummary[]): string {
  if (sessions.length === 0) return 'No sessions found for this conversation.';
  return sessions
    .map((s) => {
      const aliasPart = s.name ? ` [${s.name}]` : '';
      const titleText = s.title ?? s.label;
      const labelPart = titleText ? ` "${titleText}"` : '';
      const runtimePart = s.resolvedRuntime ?? 'pending';
      const nativePart = s.nativeSessionId ? `, nativeId=${s.nativeSessionId}` : '';
      const turnPart = s.activeTurnId
        ? `, activeTurn=${s.activeTurnId}`
        : s.lastTurnId
          ? `, lastTurn=${s.lastTurnId}`
          : '';
      const stopPart = s.lastStopReason ? `, stop=${s.lastStopReason}` : '';
      const pendingPart = s.pendingRequestCount > 0 ? `, pending=${s.pendingRequestCount}` : '';
      const lockPart = s.reviewLocked ? ', reviewLocked=true' : '';
      return `- ${s.sessionId}${aliasPart}${labelPart}: state=${s.state}, canSend=${s.canSend}, agent=${s.agentId}, runtime=${runtimePart}, tier=${s.permissionTier}${lockPart}, turns=${s.turnCount}${turnPart}${stopPart}, seq=${s.latestSeq}${nativePart}${pendingPart}`;
    })
    .join('\n');
}

export function formatNativeSessionsText(page: NativeSessionListPage): string {
  if (page.sessions.length === 0) {
    return `No native sessions reported by extra agent "${page.targetId}"${
      page.cwd ? ` for cwd=${page.cwd}` : ''
    }.`;
  }
  const lines = page.sessions.map((s) => {
    const titlePart = s.title ? ` "${s.title}"` : '';
    const updatedPart = s.updatedAt ? `, updatedAt=${s.updatedAt}` : '';
    const boundPart = s.boundSessionId
      ? `, boundSession=${s.boundSessionId}${
          s.boundSessionName ? ` [${s.boundSessionName}]` : ''
        } (historyHydrated=${Boolean(s.historyHydrated)})`
      : s.boundElsewhere
        ? ', boundElsewhere=true'
        : '';
    return `- ${s.nativeSessionId}${titlePart}: agent=${s.targetId}, cwd=${s.cwd}${updatedPart}${boundPart}`;
  });
  if (page.nextCursor) {
    lines.push(
      `\nnextCursor: ${page.nextCursor} (pass cursor=${JSON.stringify(page.nextCursor)} to inspect(action="native_sessions") for the next page)`,
    );
  }
  lines.push(
    `\nHint: For unbound sessions, pass resumeNativeSessionId="<nativeSessionId>" to run (or import from the Extra Side Chat history dialog). For sessions showing boundSession=<id>, call send(sessionId="<id>") instead; boundElsewhere=true sessions belong to another conversation and cannot be attached.`,
  );
  return lines.join('\n');
}

export function formatPeekText(peeked: PeekSessionResult, requestedId?: string): string {
  const lines = [
    `sessionId: ${peeked.session.sessionId}${peeked.session.name ? ` [${peeked.session.name}]` : ''}${
      peeked.session.label ? ` ("${peeked.session.label}")` : ''
    } (agent: ${peeked.session.agentId}, state: ${peeked.session.state}, canSend: ${peeked.session.canSend}, runtime: ${
      peeked.session.resolvedRuntime ?? 'pending'
    }${peeked.turnId ? `, turnId: ${peeked.turnId}` : ''}, cursor: ${peeked.cursor})`,
  ];

  if (peeked.outputSlice !== undefined) {
    const start = peeked.outputOffset ?? 0;
    const end = start + peeked.outputSlice.length;
    const turnArg = peeked.turnId ? `, turnId="${peeked.turnId}"` : '';
    lines.push('');
    lines.push(
      `=== OUTPUT PAGE [${start}..${end} of ${peeked.outputTotalChars ?? end}, hasMore=${Boolean(peeked.outputHasMore)}] ===`,
    );
    lines.push(peeked.outputSlice);
    if (peeked.outputHasMore) {
      lines.push('');
      lines.push(
        `[Next page: inspect(action="output", sessionId="${peeked.session.sessionId}"${turnArg}, offset=${end}, limit=200000)]`,
      );
    }
  }
  if (peeked.detailsSlice !== undefined) {
    const start = peeked.detailsOffset ?? 0;
    const end = start + peeked.detailsSlice.length;
    const reqArg = requestedId ? `, requestId="${requestedId}"` : '';
    lines.push('');
    lines.push(
      `=== REQUEST DETAILS PAGE [${start}..${end} of ${peeked.detailsTotalChars ?? end}, hasMore=${Boolean(peeked.detailsHasMore)}] ===`,
    );
    lines.push(peeked.detailsSlice);
    if (peeked.detailsHasMore) {
      lines.push('');
      lines.push(
        `[Next details page: inspect(action="request", sessionId="${peeked.session.sessionId}"${reqArg}, offset=${end}, limit=16384)]`,
      );
    }
  }
  return lines.join('\n');
}
