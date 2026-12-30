import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { slicePreservingSurrogates, truncateUtf8Safe } from '@hagency/harness-core';
import { tightenWindowsPrivateDirAcl } from '../daemon/protocol.js';
import { writePrivateFileAtomicSync } from '../state/atomic-file.js';
import type {
  ElicitationAnswerValue,
  ElicitationSchemaField,
  OmittedPendingRequestSummary,
  PendingActionRequest,
  SessionRole,
  SessionSummary,
  StopReason,
  WaitSnapshot,
} from '../types.js';

export const MAX_INLINE_OUTPUT_CHARS = 262_144;
export const MAX_INLINE_OUTPUT_BYTES = 16 * 1024;
export const MAX_SNAPSHOT_IPC_BYTES = 24 * 1024;
export const MAX_DETAILED_PENDING_REQUESTS = 8;

export const FORBIDDEN_FIXED_TASK_RPC_KEYS = [
  'mcpServers',
  'invocation',
  'command',
  'envPolicy',
] as const;

export function assertNoForbiddenFixedTaskRpcKeys(
  params: Record<string, unknown>,
  method: string,
): void {
  for (const key of FORBIDDEN_FIXED_TASK_RPC_KEYS) {
    if (Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined) {
      throw new Error(
        `Forbidden parameter "${key}" is not accepted on Extra-Harness daemon RPC "${method}".`,
      );
    }
  }
}
const MAX_OMITTED_PENDING_DIRECTORY = 48;
const MAX_DETAILS_PREVIEW_CHARS = 4_096;
const MAX_STORED_RAW_DETAILS_CHARS = 4 * 1024 * 1024;
const PREVIEW_MAX_CHARS = 200;

function extractElicitationSchemaBoth(details: Record<string, unknown> | undefined): {
  readonly fields: ElicitationSchemaField[];
  readonly lines: string[];
} {
  if (!details) return { fields: [], lines: [] };
  const candidate = details.requestedSchema ?? details.schema;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { fields: [], lines: [] };
  }
  const schema = candidate as Record<string, unknown>;
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  if (!props) return { fields: [], lines: [] };

  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === 'string')
      : [],
  );

  const entries = Object.entries(props);
  entries.sort(([a], [b]) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)));

  const fields: ElicitationSchemaField[] = [];
  const lines: string[] = [];

  for (const [fieldId, propRaw] of entries) {
    const isRequired = requiredSet.has(fieldId);
    const prop =
      propRaw && typeof propRaw === 'object' && !Array.isArray(propRaw)
        ? (propRaw as Record<string, unknown>)
        : {};
    const rawType =
      typeof prop.type === 'string'
        ? prop.type
        : Array.isArray(prop.type)
          ? prop.type.join('|')
          : 'any';
    const itemsObj =
      prop.items && typeof prop.items === 'object'
        ? (prop.items as Record<string, unknown>)
        : undefined;
    const itemType =
      rawType === 'array' && typeof itemsObj?.type === 'string'
        ? `${itemsObj.type}[]`
        : rawType;

    let fieldType: ElicitationSchemaField['type'] = 'string';
    if (rawType === 'boolean') fieldType = 'boolean';
    else if (rawType === 'integer') fieldType = 'integer';
    else if (rawType === 'number') fieldType = 'number';
    else if (rawType === 'array' && itemsObj?.type === 'string') fieldType = 'string_array';

    const constraints: string[] = [itemType, isRequired ? 'required' : 'optional'];
    let enumValues: string[] | undefined;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      enumValues = prop.enum.map((x) => String(x));
      constraints.push(`enum=${JSON.stringify(prop.enum)}`);
    } else if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
      const fieldChoices: string[] = [];
      const lineChoices: string[] = [];
      for (const entry of prop.oneOf) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (rec.const !== undefined) {
          fieldChoices.push(String(rec.const));
          lineChoices.push(JSON.stringify(rec.const));
        } else if (typeof rec.title === 'string') {
          lineChoices.push(rec.title);
        }
      }
      if (fieldChoices.length > 0) enumValues = fieldChoices;
      if (lineChoices.length > 0) constraints.push(`choices=[${lineChoices.join(', ')}]`);
    }

    let itemEnumValues: string[] | undefined;
    if (Array.isArray(itemsObj?.enum)) {
      itemEnumValues = (itemsObj.enum as unknown[]).map((x) => String(x));
      constraints.push(`itemEnum=${JSON.stringify(itemsObj.enum)}`);
    }

    for (const boundKey of [
      'minimum',
      'maximum',
      'minLength',
      'maxLength',
      'pattern',
      'format',
      'default',
    ]) {
      if (prop[boundKey] !== undefined) {
        constraints.push(`${boundKey}=${JSON.stringify(prop[boundKey])}`);
      }
    }

    let defaultValue: ElicitationAnswerValue | undefined;
    const def = prop.default;
    if (typeof def === 'string' || typeof def === 'number' || typeof def === 'boolean') {
      defaultValue = def;
    } else if (Array.isArray(def) && def.every((x) => typeof x === 'string')) {
      defaultValue = [...def];
    }

    const title =
      typeof prop.title === 'string' && prop.title.trim().length > 0
        ? prop.title.trim()
        : undefined;
    const description =
      typeof prop.description === 'string' && prop.description.trim().length > 0
        ? prop.description.replace(/\s+/g, ' ').trim().slice(0, 160)
        : undefined;
    const lineLabel = title ?? (description ? description.slice(0, 120) : '');

    fields.push({
      id: fieldId,
      type: fieldType,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required: isRequired,
      ...(enumValues ? { enumValues } : {}),
      ...(itemEnumValues ? { itemEnumValues } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
    lines.push(`field [${fieldId}] (${constraints.join(', ')})${lineLabel ? `: ${lineLabel}` : ''}`);
  }

  return { fields, lines };
}

export function extractElicitationSchemaFields(
  details: Record<string, unknown> | undefined,
): ElicitationSchemaField[] {
  return extractElicitationSchemaBoth(details).fields;
}

export function extractElicitationSchemaLines(
  details: Record<string, unknown> | undefined,
): string[] {
  return extractElicitationSchemaBoth(details).lines;
}

function stringifyBoundedPrettyJson(
  value: unknown,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const chunks: string[] = [];
  let charCount = 0;
  let truncated = false;
  const seen = new WeakSet<object>();

  const push = (str: string): boolean => {
    if (truncated) return false;
    const rem = maxChars - charCount;
    if (str.length <= rem) {
      chunks.push(str);
      charCount += str.length;
      return true;
    }
    if (rem > 0) {
      chunks.push(slicePreservingSurrogates(str, 0, rem));
      charCount += rem;
    }
    truncated = true;
    return false;
  };

  const visit = (val: unknown, depth: number): boolean => {
    if (truncated) return false;
    if (val === null || typeof val === 'boolean' || typeof val === 'number') {
      return push(JSON.stringify(val) ?? 'null');
    }
    if (typeof val === 'string') {
      const rem = Math.max(64, maxChars - charCount);
      const clipped = val.length > rem ? slicePreservingSurrogates(val, 0, rem) : val;
      const ok = push(JSON.stringify(clipped));
      if (val.length > rem) truncated = true;
      return ok && !truncated;
    }
    if (typeof val !== 'object' || val === undefined) {
      return push('null');
    }
    if (seen.has(val)) {
      return push('"[Circular]"');
    }
    if (depth >= 12) {
      truncated = true;
      return push('"[MaxDepth]"');
    }
    seen.add(val);
    const pad = '  '.repeat(depth);
    const childPad = '  '.repeat(depth + 1);
    if (Array.isArray(val)) {
      if (val.length === 0) {
        seen.delete(val);
        return push('[]');
      }
      if (!push('[\n')) {
        seen.delete(val);
        return false;
      }
      for (let i = 0; i < val.length; i += 1) {
        if (!push(childPad)) break;
        if (!visit(val[i], depth + 1)) break;
        if (i < val.length - 1 && !push(',')) break;
        if (!push('\n')) break;
      }
      seen.delete(val);
      return push(`${pad}]`);
    }
    const keys = Object.keys(val as Record<string, unknown>).filter(
      (k) => (val as Record<string, unknown>)[k] !== undefined,
    );
    if (keys.length === 0) {
      seen.delete(val);
      return push('{}');
    }
    if (!push('{\n')) {
      seen.delete(val);
      return false;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      if (!push(`${childPad}${JSON.stringify(k)}: `)) break;
      if (!visit((val as Record<string, unknown>)[k], depth + 1)) break;
      if (i < keys.length - 1 && !push(',')) break;
      if (!push('\n')) break;
    }
    seen.delete(val);
    return push(`${pad}}`);
  };

  visit(value, 0);
  return { text: chunks.join(''), truncated };
}

export function formatBoundedActionDetails(details: Record<string, unknown> | undefined): {
  readonly schemaSummary?: readonly string[];
  readonly schemaFields?: readonly ElicitationSchemaField[];
  readonly detailsPreview?: string;
  readonly detailsTruncated?: boolean;
  readonly detailsTotalChars?: number;
  readonly rawDetailsJson?: string;
} {
  if (!details || Object.keys(details).length === 0) {
    return {};
  }
  const { fields: schemaFields, lines: schemaSummary } = extractElicitationSchemaBoth(details);
  const bounded = stringifyBoundedPrettyJson(details, MAX_STORED_RAW_DETAILS_CHARS);
  if (!bounded.text) {
    return {
      ...(schemaSummary.length > 0 ? { schemaSummary } : {}),
      ...(schemaFields.length > 0 ? { schemaFields } : {}),
    };
  }
  const preview =
    bounded.text.length <= MAX_DETAILS_PREVIEW_CHARS
      ? bounded.text
      : slicePreservingSurrogates(bounded.text, 0, MAX_DETAILS_PREVIEW_CHARS);
  const detailsTruncated = bounded.truncated || preview.length < bounded.text.length;
  return {
    ...(schemaSummary.length > 0 ? { schemaSummary } : {}),
    ...(schemaFields.length > 0 ? { schemaFields } : {}),
    detailsPreview: preview,
    ...(detailsTruncated ? { detailsTruncated: true } : {}),
    detailsTotalChars: bounded.text.length,
    rawDetailsJson: bounded.text,
  };
}

export function makeCompactPreview(
  text: string | undefined,
  maxChars = PREVIEW_MAX_CHARS,
): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxChars) return collapsed;
  return `${slicePreservingSurrogates(collapsed, 0, maxChars)}…`;
}

/**
 * Emits a `0600` `.extra-agent` UUID routing stub strictly for `role === "subagent"`.
 * `side_chat` sessions never emit file stubs.
 */
export function writeSubagentRoutingStub(params: {
  readonly role: SessionRole;
  readonly sessionId: string;
  readonly agentId: string;
  readonly viewToken: string;
  readonly pluginDataDir?: string;
  readonly stateDir: string;
}): string | undefined {
  if (params.role !== 'subagent') return undefined;
  try {
    const baseDir = params.pluginDataDir ? resolve(params.pluginDataDir) : params.stateDir;
    const sessionsDir = join(baseDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      tightenWindowsPrivateDirAcl(sessionsDir);
    } else {
      try {
        chmodSync(sessionsDir, 0o700);
      } catch {}
    }
    const stubPath = join(sessionsDir, `session-${params.sessionId}.extra-agent`);
    const body = JSON.stringify({
      sessionId: params.sessionId,
      agentId: params.agentId,
      viewToken: params.viewToken,
    });
    writePrivateFileAtomicSync(stubPath, `${body}\n`);
    return pathToFileURL(stubPath).href;
  } catch {
    return undefined;
  }
}

export function unlinkSubagentRoutingStub(transcriptFileUri: string | undefined): void {
  if (!transcriptFileUri?.startsWith('file://')) return;
  try {
    const stubPath = new URL(transcriptFileUri);
    if (stubPath.pathname.endsWith('.extra-agent')) {
      rmSync(stubPath, { force: true });
    }
  } catch {}
}

function clipLabelUtf8(value: string, maxBytes: number): { readonly text: string; readonly clipped: boolean } {
  const res = truncateUtf8Safe(value, maxBytes);
  return res.truncated ? { text: `${res.slice}…`, clipped: true } : { text: value, clipped: false };
}

function buildCompactActionablePendingRequest(req: PendingActionRequest): PendingActionRequest {
  const { details: _rawDetails, ...rest } = req;
  let clippedAny = Boolean(rest.detailsTruncated);

  const titleClipped = clipLabelUtf8(rest.title, 240);
  if (titleClipped.clipped) clippedAny = true;

  const previewClipped = rest.detailsPreview ? truncateUtf8Safe(rest.detailsPreview, 512) : undefined;
  if (previewClipped?.truncated) clippedAny = true;

  const compactOptions = rest.options?.slice(0, 16).map((opt) => {
    const lbl = clipLabelUtf8(opt.label, 160);
    if (lbl.clipped) clippedAny = true;
    return {
      optionId: opt.optionId,
      label: lbl.text,
      kind: opt.kind,
    };
  });
  if (rest.options && rest.options.length > 16) clippedAny = true;

  const compactQuestions = rest.questions?.slice(0, 8).map((q) => {
    const qText = clipLabelUtf8(q.question, 240);
    const hdr = q.header ? clipLabelUtf8(q.header, 80) : undefined;
    if (qText.clipped || hdr?.clipped) clippedAny = true;
    const qOpts = q.options?.slice(0, 12).map((o) => {
      const oLbl = clipLabelUtf8(o.label, 120);
      const oDesc = o.description ? clipLabelUtf8(o.description, 96) : undefined;
      if (oLbl.clipped || oDesc?.clipped) clippedAny = true;
      return {
        label: oLbl.text,
        ...(oDesc ? { description: oDesc.text } : {}),
      };
    });
    if (q.options && q.options.length > 12) clippedAny = true;
    return {
      id: q.id,
      ...(hdr ? { header: hdr.text } : {}),
      question: qText.text,
      ...(q.isSecret ? { isSecret: true } : {}),
      ...(q.isOther ? { isOther: true } : {}),
      ...(qOpts ? { options: qOpts } : {}),
    };
  });
  if (rest.questions && rest.questions.length > 8) clippedAny = true;

  const compactSchemaSummary = rest.schemaSummary?.slice(0, 8).map((line) => {
    const c = clipLabelUtf8(line, 120);
    if (c.clipped) clippedAny = true;
    return c.text;
  });
  if (rest.schemaSummary && rest.schemaSummary.length > 8) clippedAny = true;

  const compactSchemaFields = rest.schemaFields?.slice(0, 8).map((field) => {
    const t = field.title ? clipLabelUtf8(field.title, 80) : undefined;
    const d = field.description ? clipLabelUtf8(field.description, 120) : undefined;
    if (t?.clipped || d?.clipped) clippedAny = true;
    return {
      ...field,
      ...(t ? { title: t.text } : {}),
      ...(d ? { description: d.text } : {}),
    };
  });
  if (rest.schemaFields && rest.schemaFields.length > 8) clippedAny = true;

  return {
    ...rest,
    title: titleClipped.text,
    ...(previewClipped ? { detailsPreview: previewClipped.slice } : {}),
    ...(compactOptions ? { options: compactOptions } : {}),
    ...(compactQuestions ? { questions: compactQuestions } : {}),
    ...(compactSchemaSummary ? { schemaSummary: compactSchemaSummary } : {}),
    ...(compactSchemaFields ? { schemaFields: compactSchemaFields } : {}),
    ...(clippedAny ? { detailsTruncated: true } : {}),
  };
}
export function buildBoundedWaitSnapshot(raw: {
  readonly status: 'running' | 'requires_action' | 'settled';
  readonly session: SessionSummary;
  readonly turnId?: string;
  readonly cursor: number;
  readonly output?: string;
  readonly outputTotalChars?: number;
  readonly outputTruncated?: boolean;
  readonly stopReason?: StopReason;
  readonly diagnostic?: string;
  readonly autoDeniedCount?: number;
  readonly deliveryUncertain?: boolean;
  readonly alreadyResolved?: boolean;
  readonly waitToken?: string;
  readonly pendingRequests?: readonly PendingActionRequest[];
}): WaitSnapshot {
  const boundedDiag = raw.diagnostic ? truncateUtf8Safe(raw.diagnostic, 1_024).slice : undefined;
  let outputFields: Partial<WaitSnapshot> = {};
  if (raw.output !== undefined && raw.status !== 'running') {
    const truncatedUtf8 = truncateUtf8Safe(raw.output, MAX_INLINE_OUTPUT_BYTES);
    const totalChars = Math.max(raw.output.length, raw.outputTotalChars ?? raw.output.length);
    const isTruncated = Boolean(
      raw.outputTruncated || truncatedUtf8.truncated || truncatedUtf8.slice.length < totalChars,
    );
    outputFields = {
      output: truncatedUtf8.slice,
      outputByteLength: truncatedUtf8.byteLength,
      outputTotalChars: totalChars,
      outputReturnedChars: truncatedUtf8.slice.length,
      ...(isTruncated ? { outputTruncated: true } : {}),
    };
  }

  const allPending = raw.pendingRequests ?? [];
  const baseEnvelope: WaitSnapshot = {
    status: raw.status,
    session: raw.session,
    ...(raw.turnId ? { turnId: raw.turnId } : {}),
    cursor: raw.cursor,
    ...(allPending.length === 0 ? outputFields : {}),
    ...(raw.stopReason ? { stopReason: raw.stopReason } : {}),
    ...(boundedDiag ? { diagnostic: boundedDiag } : {}),
    ...(raw.autoDeniedCount ? { autoDeniedCount: raw.autoDeniedCount } : {}),
    ...(allPending.length === 0 && raw.deliveryUncertain ? { deliveryUncertain: true } : {}),
    ...(allPending.length === 0 && raw.alreadyResolved ? { alreadyResolved: true } : {}),
    ...(raw.waitToken ? { waitToken: raw.waitToken } : {}),
  };
  if (allPending.length === 0) {
    return baseEnvelope;
  }

  // Analytical single-pass byte budgeting (avoids 13x full-snapshot JSON.stringify loop)
  const baseBytes = Buffer.byteLength(JSON.stringify(baseEnvelope), 'utf8');
  const framingReserve = 160;
  let remainingBudget = Math.max(0, MAX_SNAPSHOT_IPC_BYTES - baseBytes - framingReserve);

  const maxHead = Math.min(allPending.length, MAX_DETAILED_PENDING_REQUESTS);
  const detailed: PendingActionRequest[] = [];
  for (let i = 0; i < maxHead; i += 1) {
    const req = allPending[i]!;
    const cap = allPending.length > 1 ? 1_024 : 8_192;
    const { details: _rawDetails, ...withoutRawDetails } = req;
    let prepared: PendingActionRequest = withoutRawDetails;
    if (withoutRawDetails.detailsPreview) {
      const bounded = truncateUtf8Safe(withoutRawDetails.detailsPreview, cap);
      if (bounded.truncated) {
        prepared = { ...withoutRawDetails, detailsPreview: bounded.slice, detailsTruncated: true };
      }
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(prepared), 'utf8') + 2;
    if (itemBytes <= remainingBudget) {
      detailed.push(prepared);
      remainingBudget -= itemBytes;
    } else if (i === 0) {
      const compact = buildCompactActionablePendingRequest(prepared);
      const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8') + 2;
      if (compactBytes <= remainingBudget) {
        detailed.push(compact);
        remainingBudget -= compactBytes;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  const detailedCount = detailed.length;
  const totalOmitted = allPending.length - detailedCount;
  const omitted: OmittedPendingRequestSummary[] = [];
  if (totalOmitted > 0 && remainingBudget > 48) {
    const omittedSliceCount = Math.min(totalOmitted, MAX_OMITTED_PENDING_DIRECTORY);
    const titleCapBytes = Math.max(
      24,
      Math.min(120, Math.floor(remainingBudget / omittedSliceCount) - 96),
    );
    for (let i = 0; i < omittedSliceCount; i += 1) {
      const req = allPending[detailedCount + i]!;
      const t = truncateUtf8Safe(req.title, titleCapBytes);
      const summary: OmittedPendingRequestSummary = {
        requestId: truncateUtf8Safe(req.requestId, 80).slice,
        kind: req.kind,
        title: t.truncated ? `${t.slice}…` : t.slice,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8') + 2;
      if (entryBytes > remainingBudget) break;
      omitted.push(summary);
      remainingBudget -= entryBytes;
    }
  }

  return {
    ...baseEnvelope,
    ...(detailed.length > 0 ? { pendingRequests: detailed } : {}),
    ...(omitted.length > 0 ? { omittedPendingRequests: omitted } : {}),
    ...(totalOmitted > 0 ? { omittedPendingTotalCount: totalOmitted } : {}),
  };
}
