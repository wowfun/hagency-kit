import { truncateUtf8Safe } from '../permissions/policy.js';

export const SKILL_BODY_MAX_BYTES = 48 * 1024;
export const MAX_INVOKED_SKILLS_PER_TURN = 4;
export const MAX_EXTRACTED_SKILL_TOKENS = 64;

export interface SlashSkillTokenMatch {
  readonly sigil: '/' | '$';
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

export type AgentSkillDispatchMode = 'codex_native' | 'dsh_native' | 'inline';

const SKILL_NAME_TOKEN_STICKY_RE = /[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*/y;
const DSH_STRICT_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HTTP_METHOD_BEFORE_SLASH_RE = /(?:^|[\s([{"'`])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const TRIGGER_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const CURRENCY_AMOUNT_PART = '[0-9][0-9,._]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?';
const CURRENCY_AMOUNT_TOKEN_RE = new RegExp(`^${CURRENCY_AMOUNT_PART}$`);

function isSkillSigilPrecedingBoundary(
  text: string,
  sigilIndex: number,
  sigil: '/' | '$',
): boolean {
  if (sigilIndex <= 0) return true;
  const prev = text[sigilIndex - 1]!;
  if (/\s/.test(prev)) {
    if (sigil === '/' && (prev === ' ' || prev === '\t')) {
      let wsStart = sigilIndex - 1;
      while (wsStart > 0 && (text[wsStart - 1] === ' ' || text[wsStart - 1] === '\t')) {
        wsStart -= 1;
      }
      const probeStart = Math.max(0, wsStart - 12);
      const prefixBeforeSpaces = text.slice(probeStart, wsStart);
      if (HTTP_METHOD_BEFORE_SLASH_RE.test(prefixBeforeSpaces)) {
        return false;
      }
    }
    return true;
  }
  if (TRIGGER_WORD_CHAR_RE.test(prev)) return false;
  if (sigil === '$') {
    return prev !== '$' && prev !== '\\' && prev !== '/';
  }
  if (prev === '/' || prev === '.' || prev === ':' || prev === '@' || prev === '\\') return false;
  return true;
}

function isSkillSigilFollowingBoundary(text: string, tokenEnd: number): boolean {
  if (tokenEnd >= text.length) return true;
  const next = text[tokenEnd]!;
  if (/\s/.test(next)) return true;
  if (next === '/' || next === '\\' || next === '.' || next === ':') return false;
  if (TRIGGER_WORD_CHAR_RE.test(next)) return false;
  return true;
}

/**
 * Extract candidate `/skill-name` and `$skill-name` tokens from interactive user prose while
 * skipping fenced code blocks, inline code spans, paths (`/usr/bin`), URLs, fractions, HTTP
 * routes, and currency amounts (`$5`, `$10k`, `$9.99`).
 */
export function extractSlashSkillTokens(prompt: string): readonly SlashSkillTokenMatch[] {
  if (!prompt || (!prompt.includes('/') && !prompt.includes('$'))) return [];
  const matches: SlashSkillTokenMatch[] = [];
  const len = prompt.length;
  let i = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < len) {
    const atLineStart = i === 0 || prompt[i - 1] === '\n';
    if (atLineStart) {
      let j = i;
      while (j < len && (prompt[j] === ' ' || prompt[j] === '\t')) j += 1;
      const ch = prompt[j];
      if (ch === '`' || ch === '~') {
        let count = 0;
        while (j + count < len && prompt[j + count] === ch) count += 1;
        if (count >= 3) {
          const lineEnd = prompt.indexOf('\n', j + count);
          const nextLine = lineEnd < 0 ? len : lineEnd + 1;
          if (!inFence) {
            inFence = true;
            fenceChar = ch;
            fenceLen = count;
            i = nextLine;
            continue;
          } else if (ch === fenceChar && count >= fenceLen) {
            const rest = prompt.slice(j + count, lineEnd < 0 ? len : lineEnd).trim();
            if (rest.length === 0) {
              inFence = false;
              fenceChar = '';
              fenceLen = 0;
              i = nextLine;
              continue;
            }
          }
        }
      }
    }

    if (inFence) {
      const nl = prompt.indexOf('\n', i);
      i = nl < 0 ? len : nl + 1;
      continue;
    }

    // Skip inline code spans (`...`, ``...``)
    if (prompt[i] === '`') {
      let ticks = 0;
      while (i + ticks < len && prompt[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const closeIdx = prompt.indexOf(delim, i + ticks);
      if (closeIdx >= 0) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    const ch = prompt[i];
    if ((ch === '/' || ch === '$') && isSkillSigilPrecedingBoundary(prompt, i, ch)) {
      SKILL_NAME_TOKEN_STICKY_RE.lastIndex = i + 1;
      const m = SKILL_NAME_TOKEN_STICKY_RE.exec(prompt);
      if (m) {
        const name = m[0]!;
        const tokenEnd = i + 1 + name.length;
        const isCurrency =
          ch === '$' &&
          (CURRENCY_AMOUNT_TOKEN_RE.test(name) || !/[A-Za-z]/.test(name));
        if (!isCurrency && isSkillSigilFollowingBoundary(prompt, tokenEnd)) {
          matches.push({ sigil: ch, name, start: i, end: tokenEnd });
          if (matches.length >= MAX_EXTRACTED_SKILL_TOKENS) {
            break;
          }
          i = tokenEnd;
          continue;
        }
      }
    }

    i += 1;
  }

  return matches;
}

/**
 * Rewrite matched `/skill` or `$skill` spans to a target sigil (`$` for Codex, `/` for DSH).
 */
export function rewriteSkillTokensSigil(
  prompt: string,
  tokens: readonly SlashSkillTokenMatch[],
  matchedLowerNames: ReadonlySet<string>,
  targetSigil: '$' | '/',
): string {
  if (tokens.length === 0 || matchedLowerNames.size === 0) return prompt;
  let out = '';
  let cursor = 0;
  let changed = false;
  for (const tok of tokens) {
    if (!matchedLowerNames.has(tok.name.toLowerCase())) continue;
    if (tok.start < cursor) continue;
    if (tok.sigil === targetSigil) continue;
    out += prompt.slice(cursor, tok.start);
    out += `${targetSigil}${tok.name}`;
    cursor = tok.end;
    changed = true;
  }
  if (!changed) return prompt;
  out += prompt.slice(cursor);
  return out;
}

/**
 * Decide the best-effort dispatch mechanism for a resolved skill on a given agent:
 * - `codex`: native `UserInput` `{ type: 'skill', name, path }` + `$name` mention when the skill
 *   comes from Codex's standard roots (`.codex/skills`, `.agents/skills`, or Codex `skills/list`);
 *   inline fallback otherwise.
 * - `dsh`: native `/name` passthrough (rewriting `$name` -> `/name`) when the skill comes from
 *   DSH's native roots (`.dsh/skills` or `.agents/skills`) and uses DSH's lowercase kebab-case
 *   grammar; inline fallback otherwise.
 * - All other agents (`opencode`, `agy`, `gemini`, `codex-acp`, custom ACP): inline best-effort
 *   `<invoked_skill>` instruction block (or native passthrough when advertised without a local file).
 */
export function classifyAgentSkillDispatch(
  agentId: string,
  skill: { readonly name: string; readonly sourceSubpath: string },
): AgentSkillDispatchMode {
  const normalizedAgent = agentId.trim().toLowerCase();
  if (normalizedAgent === 'codex') {
    if (
      skill.sourceSubpath === '.codex/skills' ||
      skill.sourceSubpath === '.agents/skills' ||
      skill.sourceSubpath === 'agent:codex'
    ) {
      return 'codex_native';
    }
    return 'inline';
  }
  if (normalizedAgent === 'dsh') {
    if (
      (skill.sourceSubpath === '.dsh/skills' || skill.sourceSubpath === '.agents/skills') &&
      DSH_STRICT_SKILL_NAME_RE.test(skill.name)
    ) {
      return 'dsh_native';
    }
    return 'inline';
  }
  return 'inline';
}

/**
 * Strip a leading UTF-8 BOM and YAML frontmatter block (`--- ... ---`) from a `SKILL.md` file.
 */
export function stripSkillFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/^\uFEFF/, '');
  if (normalized.startsWith('---\n') || normalized.startsWith('---\r\n')) {
    const endMatch = /\r?\n---(?:\r?\n|$)/.exec(normalized.slice(3));
    if (endMatch) {
      return normalized.slice(3 + endMatch.index + endMatch[0].length).trim();
    }
  }
  return normalized.trim();
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function sanitizeSkillBodyFraming(body: string): string {
  return body
    .replaceAll(/<\/?invoked_skill\b/gi, (m) => `&lt;${m.slice(1)}`)
    .replaceAll(/<\/?skill_instructions\b/gi, (m) => `&lt;${m.slice(1)}`);
}

/**
 * Render a bounded best-effort `<invoked_skill>` instruction block for agents without
 * native slash-skill loading (or when invoking a skill from a cross-agent directory).
 */
export function formatInvokedSkillBlock(params: {
  readonly name: string;
  readonly baseDir: string;
  readonly skillFilePath: string;
  readonly body?: string;
  readonly bodyTruncatedOnRead?: boolean;
  readonly maxBytes: number;
}): string {
  const { name, baseDir, skillFilePath, body, bodyTruncatedOnRead, maxBytes } = params;
  if (maxBytes <= 0) return '';

  const openTag = `<invoked_skill name="${escapeXmlAttr(name)}" base_dir="${escapeXmlAttr(baseDir)}">`;
  const closeTag = '</invoked_skill>';
  const pointerFallback = [
    openTag,
    `The user explicitly invoked \`/${name}\`. Read and follow the skill instructions at \`${skillFilePath}\` before acting (resolve relative paths against \`${baseDir}\`).`,
    closeTag,
  ].join('\n');

  if (!body || body.trim().length === 0) {
    return Buffer.byteLength(pointerFallback, 'utf8') <= maxBytes ? pointerFallback : '';
  }

  const sanitizedBody = sanitizeSkillBodyFraming(body.trim());
  const header = [
    openTag,
    `The user explicitly invoked \`/${name}\`. Follow these skill instructions for this turn. Resolve relative paths mentioned below against \`base_dir\` and read referenced files only as needed.`,
    '',
    '<skill_instructions>',
  ].join('\n');
  const truncNotice = `\n\n[Skill instructions truncated; read the full file at ${skillFilePath} if needed.]`;
  const footer = `\n</skill_instructions>\n${closeTag}`;

  const fixedBytes = Buffer.byteLength(`${header}\n${footer}`, 'utf8');
  const noticeBytes = Buffer.byteLength(truncNotice, 'utf8');
  const fullBodyBytes = Buffer.byteLength(sanitizedBody, 'utf8');

  if (fixedBytes + fullBodyBytes + (bodyTruncatedOnRead ? noticeBytes : 0) <= maxBytes) {
    return `${header}\n${sanitizedBody}${bodyTruncatedOnRead ? truncNotice : ''}${footer}`;
  }

  const availableForBody = maxBytes - fixedBytes - noticeBytes;
  if (availableForBody >= 256) {
    const sliced = truncateUtf8Safe(sanitizedBody, availableForBody);
    return `${header}\n${sliced.slice}${truncNotice}${footer}`;
  }

  return Buffer.byteLength(pointerFallback, 'utf8') <= maxBytes ? pointerFallback : '';
}
