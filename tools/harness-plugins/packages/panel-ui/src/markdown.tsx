import type { ComponentChildren } from 'preact';
import { useMemo } from 'preact/hooks';

export interface MarkdownLinkHandlers {
  onOpenHttpUrl?(url: string): void;
  onOpenFileUri?(uri: string): void;
}

export function classifySafeLinkScheme(rawHref: string): 'http' | 'file' | 'blocked' {
  const trimmed = rawHref.trim();
  if (!trimmed) return 'blocked';
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:') return 'http';
    if (proto === 'file:') return 'file';
    return 'blocked';
  } catch {
    return 'blocked';
  }
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;

function renderInlineMarkdown(
  line: string,
  handlers?: MarkdownLinkHandlers,
  keyPrefix = 'in',
): ComponentChildren[] {
  const nodes: ComponentChildren[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN_RE.lastIndex = 0;
  let tokenIdx = 0;

  while ((match = INLINE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const k = `${keyPrefix}-${tokenIdx++}`;
    if (match[1]) {
      nodes.push(
        <code key={k} class="md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      nodes.push(<strong key={k}>{match[2].slice(2, -2)}</strong>);
    } else if (match[3]) {
      nodes.push(<em key={k}>{match[3].slice(1, -1)}</em>);
    } else if (match[4]) {
      const label = match[5] ?? '';
      const rawHref = match[6] ?? '';
      const scheme = classifySafeLinkScheme(rawHref);
      if (scheme === 'http') {
        nodes.push(
          <a
            key={k}
            href={rawHref}
            class="md-link"
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              handlers?.onOpenHttpUrl?.(rawHref);
            }}
          >
            {label}
          </a>,
        );
      } else if (scheme === 'file') {
        nodes.push(
          <button
            key={k}
            type="button"
            class="md-file-btn"
            title={rawHref}
            onClick={() => handlers?.onOpenFileUri?.(rawHref)}
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(
          <span key={k} class="md-blocked-link" title="Blocked unsupported URL scheme">
            {label}
          </span>,
        );
      }
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

/**
 * Pure Preact VNode Markdown renderer:
 * - Never invokes `innerHTML` / `dangerouslySetInnerHTML`, so raw HTML (`<script>`, `<img onerror>`)
 *   is rendered strictly as inert text nodes.
 * - Tolerates unclosed fenced code blocks during live streaming.
 * - Restricts interactive links strictly to `http(s):` (`app.openLink`) and `file:` (`toggle-aux-pane`).
 */
export function SafeMarkdown({
  text,
  handlers,
}: {
  readonly text: string;
  readonly handlers?: MarkdownLinkHandlers;
}) {
  const blocks = useMemo(() => {
    if (!text) return null;
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const out: ComponentChildren[] = [];

    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const rawLine = lines[i]!;
      const trimmed = rawLine.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        const fence = trimmed.slice(0, 3);
        const lang = trimmed.slice(3).trim();
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i]!.trim().startsWith(fence)) {
          codeLines.push(lines[i]!);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push(
          <div key={`b-${blockKey++}`} class="md-code-wrap">
            {lang ? <div class="md-code-lang">{lang}</div> : null}
            <pre class="md-pre">
              <code>{codeLines.join('\n')}</code>
            </pre>
          </div>,
        );
        continue;
      }

      const isBlockStarter = (t: string): boolean =>
        t.startsWith('```') ||
        t.startsWith('~~~') ||
        /^#{1,6}(?:\s|$)/.test(t) ||
        t.startsWith('>') ||
        /^(?:[-*+]|\d+\.)\s+/.test(t);

      const headingMatch = /^(#{1,6})(?:\s+(.*))?$/.exec(trimmed);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        const headingText = (headingMatch[2] ?? '').trim();
        const content = headingText
          ? renderInlineMarkdown(headingText, handlers, `h-${blockKey}`)
          : '';
        const k = `b-${blockKey++}`;
        if (level === 1) out.push(<h2 key={k} class="md-h1">{content}</h2>);
        else if (level === 2) out.push(<h3 key={k} class="md-h2">{content}</h3>);
        else out.push(<h4 key={k} class="md-h3">{content}</h4>);
        i += 1;
        continue;
      }

      if (trimmed.startsWith('>')) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i]!.trim().startsWith('>')) {
          quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
          i += 1;
        }
        const k = `b-${blockKey++}`;
        out.push(
          <blockquote key={k} class="md-quote">
            {renderInlineMarkdown(quoteLines.join(' '), handlers, k)}
          </blockquote>,
        );
        continue;
      }

      if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
        const items: string[] = [];
        const ordered = /^\d+\.\s+/.test(trimmed);
        while (i < lines.length && /^(?:[-*+]|\d+\.)\s+/.test(lines[i]!.trim())) {
          items.push(lines[i]!.trim().replace(/^(?:[-*+]|\d+\.)\s+/, ''));
          i += 1;
        }
        const k = `b-${blockKey++}`;
        const ListTag = ordered ? 'ol' : 'ul';
        out.push(
          <ListTag key={k} class="md-list">
            {items.map((item, idx) => (
              <li key={`${k}-li-${idx}`}>
                {renderInlineMarkdown(item, handlers, `${k}-li-${idx}`)}
              </li>
            ))}
          </ListTag>,
        );
        continue;
      }

      const paraLines: string[] = [lines[i]!];
      i += 1;
      while (
        i < lines.length &&
        lines[i]!.trim().length > 0 &&
        !isBlockStarter(lines[i]!.trim())
      ) {
        paraLines.push(lines[i]!);
        i += 1;
      }
      const k = `b-${blockKey++}`;
      out.push(
        <p key={k} class="md-p">
          {renderInlineMarkdown(paraLines.join(' '), handlers, k)}
        </p>,
      );
    }

    return out;
  }, [text, handlers]);

  if (!blocks) return null;
  return <div class="md-root">{blocks}</div>;
}
