import { bindCopyFeedback } from "./button.js";
import { setCssVar } from "@pretty-aui/core/dom";
import {
  createAnsiTerminalBuffer,
  type AnsiLine,
} from "@pretty-aui/session/ansi";
import {
  isToolStatusActive,
  type SessionToolItem,
  type ToolPresentation,
} from "@pretty-aui/session/tools";

type ToolDiffPresentation = Extract<ToolPresentation, { kind: "diff" }>;

export interface ToolBlockLabels {
  readonly copy?: string;
  readonly copied?: string;
  readonly truncated?: string;
  readonly terminalTitle?: string;
  readonly terminalCommand?: string;
  readonly terminalOutput?: string;
  readonly noOutput?: string;
  readonly inputLabel?: string;
  readonly outputLabel?: string;
  readonly statusLabel?: (status: string) => string;
  readonly showMoreLines?: (remaining: number) => string;
  readonly showMoreSubcalls?: (remaining: number) => string;
  readonly showLessLines?: string;
}

const INITIAL_ROW_LIMIT = 20;
const MAX_ROWS = 500;
const ROW_LIMITS: readonly number[] = [INITIAL_ROW_LIMIT, 40, 80];
const MAX_TERMINAL_DOM_LINES = 4_000;

function sliceHeadAndTailLines(
  raw: string,
  headCount: number,
  tailCount: number,
): {
  readonly entries: readonly {
    readonly index: number;
    readonly text: string;
  }[];
  readonly totalLines: number;
} {
  if (!raw) return { entries: [], totalLines: 0 };
  let totalLines = 1;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 10) totalLines += 1;
  }
  if (totalLines <= headCount + tailCount) {
    return {
      entries: raw.split("\n").map((text, index) => ({ index, text })),
      totalLines,
    };
  }
  const head: { readonly index: number; readonly text: string }[] = [];
  let start = 0;
  for (let idx = 0; idx < headCount; idx += 1) {
    const nl = raw.indexOf("\n", start);
    head.push({
      index: idx,
      text: nl === -1 ? raw.slice(start) : raw.slice(start, nl),
    });
    if (nl === -1) break;
    start = nl + 1;
  }
  const tailRev: string[] = [];
  let end = raw.length;
  for (let k = 0; k < tailCount; k += 1) {
    const nl = end > 0 ? raw.lastIndexOf("\n", end - 1) : -1;
    tailRev.push(nl === -1 ? raw.slice(0, end) : raw.slice(nl + 1, end));
    if (nl === -1) break;
    end = nl;
  }
  tailRev.reverse();
  const tailStartIdx = totalLines - tailRev.length;
  const tail = tailRev.map((text, offset) => ({
    index: tailStartIdx + offset,
    text,
  }));
  return { entries: [...head, ...tail], totalLines };
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  txt?: string,
): HTMLElementTagNameMap[K] {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (txt !== undefined) n.textContent = txt;
  return n;
}

export function isAllowedToolUri(uri: string, doc: Document): boolean {
  try {
    return /^(https?:|mailto:)$/.test(
      new URL(uri, doc.baseURI || "http://localhost/").protocol,
    );
  } catch {
    return false;
  }
}

function formatPromptCwd(cwd?: string): string {
  if (!cwd) return "$";
  const trimmed = cwd.replace(/[/\\]+$/, "");
  if (!trimmed) return cwd;
  const segment = trimmed.split(/[/\\]/).pop();
  return segment ? `${segment} $` : `${cwd} $`;
}

function formatDisplayInput(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

function diffRows(d: ToolDiffPresentation) {
  const a = d.oldText ? d.oldText.split("\n") : [];
  const b = d.newText ? d.newText.split("\n") : [];
  let prefix = 0;
  const m = Math.min(a.length, b.length);
  while (prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let oldEnd = a.length - 1;
  let newEnd = b.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && a[oldEnd] === b[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const out: (readonly ["ctx" | "add" | "del", string])[] = [];
  for (let i = Math.max(0, prefix - 2); i < prefix; i += 1)
    out.push(["ctx", a[i] ?? ""]);
  for (let i = prefix; i <= oldEnd; i += 1) out.push(["del", a[i] ?? ""]);
  for (let i = prefix; i <= newEnd; i += 1) out.push(["add", b[i] ?? ""]);
  for (
    let i = oldEnd + 1, rowLimit = Math.min(a.length, oldEnd + 3);
    i < rowLimit;
    i += 1
  )
    out.push(["ctx", a[i] ?? ""]);
  return out;
}

function renderTerminalLine(doc: Document, line: AnsiLine, committed: boolean) {
  const body = doc.createElement("span");
  for (const { text, ...style } of line.spans) {
    if (!Object.keys(style).length) {
      body.append(text);
      continue;
    }
    const span = el(doc, "span", "aui-terminal__span", text);
    if (style.bold) span.dataset["bold"] = "true";
    if (style.dim) span.dataset["dim"] = "true";
    if (style.italic) span.dataset["italic"] = "true";
    if (style.underline) span.dataset["underline"] = "true";
    if (style.strikethrough) span.dataset["strike"] = "true";
    if (style.fgSlot) span.dataset["fgSlot"] = style.fgSlot;
    else if (style.fgColor || style.bgColor || style.inverse) {
      span.dataset["customRgb"] = "true";
      const foreground =
        style.fgColor ??
        (style.inverse ? "var(--aui-surface-base)" : undefined);
      const background =
        style.bgColor ?? (style.inverse ? "var(--aui-ink-primary)" : undefined);
      if (foreground) setCssVar(span, "--aui-ansi-fg", foreground);
      if (background) setCssVar(span, "--aui-ansi-bg", background);
    }
    body.append(span);
  }
  if (committed) body.append("\n");
  return body;
}

function resolveToolStreamOffsets(
  item: SessionToolItem,
  textLength: number,
): {
  readonly hasCursor: boolean;
  readonly startOffset: number;
  readonly endOffset: number | undefined;
} {
  const endOffset = item.outputOffset;
  const hasCursor =
    item.outputEpoch !== undefined &&
    (endOffset !== undefined || item.outputStartOffset !== undefined);
  const startOffset =
    item.outputStartOffset ??
    (endOffset !== undefined ? Math.max(0, endOffset - textLength) : 0);
  return { hasCursor, startOffset, endOffset };
}

function mountTerminalOutput(viewport: HTMLElement) {
  const doc = viewport.ownerDocument;
  const buffer = createAnsiTerminalBuffer({ maxLines: MAX_TERMINAL_DOM_LINES });
  const linesHost = doc.createElement("span");
  let truncationNode: HTMLSpanElement | undefined;
  let previousOutput = "";
  let prevEpoch: number | undefined;
  let prevEndOffset: number | undefined;
  let prevStartOffset = 0;
  let renderedTotalCommitted = 0;
  let renderedDropped = 0;
  let renderedCommittedCount = 0;
  let activeLine: HTMLElement | undefined;

  return (
    output: string,
    truncationMarker: string,
    epoch: number | undefined,
    startOffset: number,
    endOffset: number | undefined,
    hasStreamCursor: boolean,
    reset: boolean,
    followTail: boolean,
  ) => {
    const wasAtBottom =
      followTail &&
      (viewport.scrollHeight <= viewport.clientHeight + 1 ||
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <=
          24);

    if (!linesHost.parentElement) {
      viewport.replaceChildren(linesHost);
    }
    if (truncationMarker) {
      if (!truncationNode) {
        truncationNode = doc.createElement("span");
      }
      if (truncationNode.textContent !== truncationMarker) {
        truncationNode.textContent = truncationMarker;
      }
      if (viewport.firstChild !== truncationNode) {
        viewport.insertBefore(truncationNode, linesHost);
      }
    } else if (truncationNode?.parentElement) {
      truncationNode.remove();
    }

    let delta: string;
    let shouldReset = reset;
    if (hasStreamCursor && endOffset !== undefined) {
      const windowAdvanced = startOffset !== prevStartOffset;
      const deltaLen =
        !windowAdvanced && prevEpoch === epoch && prevEndOffset !== undefined
          ? endOffset - prevEndOffset
          : -1;
      if (!shouldReset && deltaLen >= 0 && deltaLen <= output.length) {
        delta = deltaLen === 0 ? "" : output.slice(output.length - deltaLen);
      } else {
        shouldReset = true;
        delta = output;
      }
      prevEpoch = epoch;
      prevStartOffset = startOffset;
      prevEndOffset = endOffset;
      previousOutput = "";
    } else {
      if (
        !shouldReset &&
        startOffset === prevStartOffset &&
        output.startsWith(previousOutput)
      ) {
        delta = output.slice(previousOutput.length);
      } else {
        shouldReset = true;
        delta = output;
      }
      prevEpoch = epoch;
      prevStartOffset = startOffset;
      prevEndOffset = endOffset;
      previousOutput = output;
    }

    if (shouldReset) {
      linesHost.replaceChildren();
      buffer.clear();
      renderedTotalCommitted = 0;
      renderedDropped = 0;
      renderedCommittedCount = 0;
      activeLine = undefined;
    }

    if (!delta && !shouldReset) return;
    buffer.append(delta);
    activeLine?.remove();
    activeLine = undefined;

    if (buffer.droppedLines > renderedDropped) {
      const toRemove = Math.min(
        renderedCommittedCount,
        buffer.droppedLines - renderedDropped,
      );
      for (let i = 0; i < toRemove; i += 1) {
        linesHost.firstElementChild?.remove();
      }
      renderedCommittedCount -= toRemove;
      renderedDropped = buffer.droppedLines;
    }

    const startIndex = Math.max(
      0,
      renderedTotalCommitted - buffer.droppedLines,
    );
    const unreadLines = buffer.readLines(startIndex);
    const remainingCommitted = buffer.committedLineCount - startIndex;
    const fragment = doc.createDocumentFragment();
    for (let i = 0; i < unreadLines.length; i += 1) {
      const committed = i < remainingCommitted;
      const element = renderTerminalLine(doc, unreadLines[i]!, committed);
      fragment.append(element);
      if (committed) {
        renderedCommittedCount += 1;
      } else {
        activeLine = element;
      }
    }
    renderedTotalCommitted = buffer.droppedLines + buffer.committedLineCount;
    linesHost.append(fragment);
    if (wasAtBottom && viewport.scrollHeight > viewport.clientHeight) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  };
}

export interface MountedRichToolBlock {
  readonly element: HTMLElement;
  destroy(): void;
  update(item: SessionToolItem): void;
}

export function createRichToolBlock(options: {
  readonly doc: Document;
  readonly item: SessionToolItem;
  readonly labels?: ToolBlockLabels;
}): MountedRichToolBlock {
  const { doc, labels } = options;
  const root = el(doc, "div", "aui-tool-block");
  const header = el(doc, "div", "aui-tool-block__header");
  const titleEl = el(doc, "span", "aui-tool-block__title");
  const terminalPrompt = el(doc, "div", "aui-terminal__prompt");
  terminalPrompt.hidden = true;
  const right = el(doc, "div", "aui-tool__meta");
  const terminalStatus = el(doc, "span", "aui-badge aui-terminal__status");
  terminalStatus.dataset["status"] = "failed";
  terminalStatus.hidden = true;
  let copyText = "";
  const copyLabel = labels?.copy ?? "Copy";
  const copyBtn = el(doc, "button", "aui-btn aui-btn--ghost", copyLabel);
  copyBtn.type = "button";
  const destroyCopy = bindCopyFeedback(copyBtn, () => copyText, true, labels);
  right.append(terminalStatus, copyBtn);
  header.append(titleEl, terminalPrompt, right);

  const viewport = el(doc, "div", "aui-tool-block__viewport");
  const terminalEmpty = el(
    doc,
    "div",
    "aui-terminal__empty",
    labels?.noOutput ?? "(no output)",
  );
  terminalEmpty.hidden = true;

  // Dual-pane IN / OUT card for `io` and `generic` tool calls (DSH IoCard layout)
  const ioCard = el(doc, "div", "aui-io-card");
  ioCard.hidden = true;
  const ioInSection = el(doc, "div", "aui-io-card__section");
  ioInSection.dataset["section"] = "in";
  const ioInLabel = el(
    doc,
    "span",
    "aui-io-card__label",
    labels?.inputLabel ?? "IN",
  );
  const ioInText = el(doc, "div", "aui-io-card__text");
  ioInSection.append(ioInLabel, ioInText);

  const ioDivider = el(doc, "span", "aui-io-card__divider");
  ioDivider.setAttribute("aria-hidden", "true");

  const ioOutSection = el(doc, "div", "aui-io-card__section");
  ioOutSection.dataset["section"] = "out";
  const ioOutLabel = el(
    doc,
    "span",
    "aui-io-card__label",
    labels?.outputLabel ?? "OUT",
  );
  const ioOutText = el(doc, "div", "aui-io-card__text");
  ioOutSection.append(ioOutLabel, ioOutText);

  const ioCopyBtn = el(
    doc,
    "button",
    "aui-btn aui-btn--ghost aui-io-card__copy",
    copyLabel,
  );
  ioCopyBtn.type = "button";
  const destroyIoCopy = bindCopyFeedback(
    ioCopyBtn,
    () => copyText,
    true,
    labels,
  );
  ioCard.append(ioInSection, ioDivider, ioOutSection);

  let updateTerminal: ReturnType<typeof mountTerminalOutput> | undefined;
  const more = el(doc, "button", "aui-tool-block__more");
  more.type = "button";
  more.hidden = true;
  root.append(header, viewport, terminalEmpty, ioCard, more);

  let rowLimit = INITIAL_ROW_LIMIT;
  let expanded = false;
  let currentItem: SessionToolItem;
  let lastTerminalCommandKey = "";
  let cachedRawIn: string | undefined;
  let cachedFormattedIn = "";
  let ioOutTextNode: Text | null = null;
  let prevIoOutEpoch: number | undefined;
  let prevIoOutStartOffset = 0;
  let prevIoOutEndOffset: number | undefined;
  let prevIoOutTruncationMarker = "";
  let prevIoOutString = "";

  const clearIoPaneDom = () => {
    if (cachedRawIn !== undefined || ioInText.textContent) {
      cachedRawIn = undefined;
      cachedFormattedIn = "";
      ioInText.textContent = "";
    }
    if (ioOutTextNode !== null || ioOutText.textContent) {
      ioOutText.replaceChildren();
      ioOutTextNode = null;
      prevIoOutEpoch = undefined;
      prevIoOutStartOffset = 0;
      prevIoOutEndOffset = undefined;
      prevIoOutTruncationMarker = "";
      prevIoOutString = "";
      delete ioOutText.dataset["error"];
    }
  };

  const formatRemaining = (n: number) =>
    labels?.showMoreLines ? labels.showMoreLines(n) : `... more ${n} lines`;

  more.addEventListener("click", () => {
    const k = currentItem.presentation.kind;
    if (k === "read" || k === "diff") expanded = !expanded;
    else if (more.dataset["collapseReady"] === "true")
      rowLimit = INITIAL_ROW_LIMIT;
    else rowLimit = ROW_LIMITS.find((s) => s > rowLimit) ?? MAX_ROWS;
    render(currentItem);
  });

  const updateRowLimitButton = (total: number) => {
    const rem = total - rowLimit;
    const col =
      (rem <= 0 || rowLimit === MAX_ROWS) &&
      rowLimit > INITIAL_ROW_LIMIT &&
      total > INITIAL_ROW_LIMIT;
    if (rem > 0 && col)
      viewport.append(el(doc, "div", undefined, formatRemaining(rem)));
    more.hidden = rem <= 0 && !col;
    more.dataset["collapseReady"] = String(col);
    if (more.hidden) more.removeAttribute("aria-expanded");
    else {
      more.setAttribute("aria-expanded", String(col));
      more.textContent = col
        ? (labels?.showLessLines ?? "Show less")
        : formatRemaining(rem);
    }
  };

  const updateFoldButton = (omit: number) => {
    more.hidden = omit <= 0;
    if (omit <= 0) return more.removeAttribute("aria-expanded");
    more.setAttribute("aria-expanded", String(expanded));
    more.textContent = expanded
      ? (labels?.showLessLines ?? "Show less")
      : formatRemaining(omit);
  };

  const render = (item: SessionToolItem) => {
    const previous = currentItem;
    currentItem = item;
    copyText = item.copyText;
    copyBtn.hidden = !copyText;
    ioCopyBtn.hidden = !copyText;
    const presentation = item.presentation;
    const truncationMarker = item.outputTruncated
      ? `${labels?.truncated ?? "[…truncated head…]"}\n`
      : "";
    const terminal = presentation.kind === "terminal";
    const isIoDualPane =
      presentation.kind === "io" || presentation.kind === "generic";

    if (previous?.presentation.kind !== presentation.kind) {
      updateTerminal = terminal ? mountTerminalOutput(viewport) : undefined;
      lastTerminalCommandKey = "";
      root.classList.toggle("aui-tool-block--terminal", terminal);
      root.classList.toggle("aui-tool-block--io", isIoDualPane);
      for (const pane of [header, viewport]) {
        if (terminal) pane.tabIndex = 0;
        else pane.removeAttribute("tabindex");
      }
      header.role = terminal ? "group" : null;
      header.ariaLabel = terminal
        ? (labels?.terminalCommand ?? "Command")
        : null;
      viewport.role = terminal ? "group" : null;
      viewport.ariaLabel = terminal
        ? (labels?.terminalOutput ?? "Command output")
        : null;
      if (!terminal) {
        terminalStatus.hidden = true;
        terminalEmpty.hidden = true;
        delete root.dataset["hasBody"];
      }
      if (presentation.kind !== "code") {
        delete viewport.dataset["codeViewport"];
      }
      if (!isIoDualPane) {
        clearIoPaneDom();
      }
    }

    header.hidden = isIoDualPane;
    titleEl.hidden = terminal;
    terminalPrompt.hidden = !terminal;
    ioCard.hidden = !isIoDualPane;

    if (isIoDualPane) {
      viewport.hidden = true;
      terminalEmpty.hidden = true;
      more.hidden = true;
      more.removeAttribute("aria-expanded");

      const rawIn =
        presentation.kind === "io"
          ? (presentation.inputJson ?? item.inputText ?? "")
          : (item.inputText ?? "");
      const rawInChanged = rawIn !== cachedRawIn;
      if (rawInChanged) {
        cachedRawIn = rawIn;
        cachedFormattedIn = rawIn ? formatDisplayInput(rawIn) : "";
      }
      const hasIn = cachedFormattedIn.length > 0;
      ioInSection.hidden = !hasIn;
      if (hasIn) {
        if (rawInChanged || !ioInText.firstChild) {
          ioInText.textContent = cachedFormattedIn;
        }
      } else if (ioInText.firstChild) {
        ioInText.textContent = "";
      }

      const usingCustomIoJson =
        presentation.kind === "io" && presentation.outputJson !== undefined;
      const outBody = usingCustomIoJson
        ? presentation.outputJson!
        : item.outputText;
      const hasOut = Boolean(outBody);

      ioDivider.hidden = !(hasIn && hasOut);
      ioOutSection.hidden = !hasOut;

      if (hasOut) {
        const streamInfo = usingCustomIoJson
          ? { hasCursor: false, startOffset: 0, endOffset: undefined }
          : resolveToolStreamOffsets(item, outBody.length);
        let appendedIncrementally = false;
        if (ioOutTextNode && truncationMarker === prevIoOutTruncationMarker) {
          if (streamInfo.hasCursor && streamInfo.endOffset !== undefined) {
            const deltaLen =
              streamInfo.startOffset === prevIoOutStartOffset &&
              item.outputEpoch === prevIoOutEpoch &&
              prevIoOutEndOffset !== undefined
                ? streamInfo.endOffset - prevIoOutEndOffset
                : -1;
            if (deltaLen >= 0 && deltaLen <= outBody.length) {
              if (deltaLen > 0) {
                ioOutTextNode.appendData(
                  outBody.slice(outBody.length - deltaLen),
                );
              }
              appendedIncrementally = true;
            }
          } else if (
            streamInfo.startOffset === prevIoOutStartOffset &&
            outBody.startsWith(prevIoOutString)
          ) {
            const delta = outBody.slice(prevIoOutString.length);
            if (delta) {
              ioOutTextNode.appendData(delta);
            }
            appendedIncrementally = true;
          }
        }
        if (!appendedIncrementally) {
          const fullOut = `${truncationMarker}${outBody}`;
          if (!ioOutTextNode || ioOutText.firstChild !== ioOutTextNode) {
            ioOutTextNode = doc.createTextNode(fullOut);
            ioOutText.replaceChildren(ioOutTextNode);
          } else {
            ioOutTextNode.data = fullOut;
          }
        }
        prevIoOutEpoch = item.outputEpoch;
        prevIoOutStartOffset = streamInfo.startOffset;
        prevIoOutEndOffset = streamInfo.endOffset;
        prevIoOutTruncationMarker = truncationMarker;
        prevIoOutString = streamInfo.hasCursor ? "" : outBody;

        if (item.status === "failed") {
          if (ioOutText.dataset["error"] !== "true") {
            ioOutText.dataset["error"] = "true";
          }
        } else if (ioOutText.dataset["error"] !== undefined) {
          delete ioOutText.dataset["error"];
        }
      } else if (ioOutTextNode !== null || ioOutText.firstChild) {
        ioOutText.replaceChildren();
        ioOutTextNode = null;
        prevIoOutEpoch = undefined;
        prevIoOutStartOffset = 0;
        prevIoOutEndOffset = undefined;
        prevIoOutTruncationMarker = "";
        prevIoOutString = "";
        delete ioOutText.dataset["error"];
      }

      const copyHost = hasIn ? ioInSection : hasOut ? ioOutSection : undefined;
      if (copyHost && ioCopyBtn.parentElement !== copyHost) {
        copyHost.appendChild(ioCopyBtn);
      }

      root.hidden = !hasIn && !hasOut;
      return;
    }

    if (presentation.kind === "diff") {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      titleEl.textContent = presentation.path;
      const rows = diffRows(presentation);
      const omit = rows.length - 7;
      const head = expanded ? MAX_ROWS / 2 : 3;
      const tail = expanded ? MAX_ROWS / 2 : 4;
      const omitted = rows.length - head - tail;
      const sl =
        omitted > 0 ? [...rows.slice(0, head), ...rows.slice(-tail)] : rows;
      const box = el(doc, "div", "aui-diff__rows");
      for (const [k, txt] of sl) {
        if (omitted > 0 && box.childElementCount === head)
          box.append(el(doc, "div", "aui-diff__gap", formatRemaining(omitted)));
        const r = el(doc, "div", "aui-diff__line");
        r.dataset["kind"] = k;
        r.append(
          el(doc, "span", "aui-diff__bar"),
          el(
            doc,
            "span",
            "aui-diff__content",
            `${k === "add" ? "+" : k === "del" ? "-" : " "} ${txt}`,
          ),
        );
        box.append(r);
      }
      viewport.replaceChildren(box);
      updateFoldButton(omit);
    } else if (presentation.kind === "terminal") {
      const rawCommand = presentation.command ?? item.inputText ?? item.title;
      const cmdKey = `${presentation.cwd ?? ""}\0${rawCommand}`;
      if (cmdKey !== lastTerminalCommandKey) {
        lastTerminalCommandKey = cmdKey;
        const normalized = rawCommand.endsWith("\n")
          ? rawCommand.slice(0, -1)
          : rawCommand;
        const cmdLines = normalized.split("\n");
        terminalPrompt.replaceChildren(
          ...cmdLines.map((line, index) => {
            const row = el(doc, "div", "aui-terminal__prompt-line");
            const prefix =
              index === 0 ? formatPromptCwd(presentation.cwd) : "$";
            row.append(
              el(doc, "span", "aui-terminal__cwd", prefix),
              el(doc, "span", "aui-terminal__cmd", line),
            );
            return row;
          }),
        );
      }

      const exitText = presentation.background
        ? ""
        : presentation.signal
          ? presentation.signal
          : presentation.exitCode !== undefined &&
              presentation.exitCode !== null &&
              presentation.exitCode !== 0
            ? `exit ${presentation.exitCode}`
            : "";
      terminalStatus.hidden = !exitText;
      if (exitText && terminalStatus.textContent !== exitText) {
        terminalStatus.textContent = exitText;
      }

      const hasOutput = Boolean(item.outputText || truncationMarker);
      const showEmptyPlaceholder =
        !hasOutput &&
        !presentation.background &&
        !isToolStatusActive(item.status);

      viewport.hidden = !hasOutput;
      terminalEmpty.hidden = !showEmptyPlaceholder;
      if (hasOutput || showEmptyPlaceholder) {
        root.dataset["hasBody"] = "true";
      } else {
        delete root.dataset["hasBody"];
      }

      const streamInfo = resolveToolStreamOffsets(item, item.outputText.length);
      const prevStreamInfo =
        previous?.presentation.kind === "terminal"
          ? resolveToolStreamOffsets(previous, previous.outputText.length)
          : null;
      if (
        previous?.presentation.kind !== "terminal" ||
        previous.outputText !== item.outputText ||
        previous.outputEpoch !== item.outputEpoch ||
        prevStreamInfo?.startOffset !== streamInfo.startOffset ||
        prevStreamInfo?.endOffset !== streamInfo.endOffset ||
        previous.outputTruncated !== item.outputTruncated
      ) {
        updateTerminal?.(
          item.outputText,
          truncationMarker,
          item.outputEpoch,
          streamInfo.startOffset,
          streamInfo.endOffset,
          streamInfo.hasCursor,
          previous?.presentation.kind !== "terminal",
          isToolStatusActive(item.status),
        );
      }
      more.hidden = true;
      more.removeAttribute("aria-expanded");
    } else if (presentation.kind === "read") {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      const startLine = presentation.startLine;
      const validEndLine =
        startLine !== undefined &&
        presentation.endLine !== undefined &&
        presentation.endLine >= startLine
          ? presentation.endLine
          : undefined;
      titleEl.textContent = `${presentation.path}${startLine !== undefined ? (validEndLine !== undefined ? `:${startLine}-${validEndLine}` : `:${startLine}`) : ""}`;
      const st = presentation.startLine ?? 1;
      const count = expanded ? MAX_ROWS / 2 : 4;
      const sliced = sliceHeadAndTailLines(item.outputText, count, count);
      const omit = sliced.totalLines - 8;
      const gutterDigits = Math.max(
        3,
        String(st + Math.max(0, sliced.totalLines - 1)).length,
      );
      setCssVar(viewport, "--aui-read-gutter", `${gutterDigits}ch`);
      viewport.replaceChildren(
        ...sliced.entries.map(({ index, text }) => {
          const r = el(doc, "div", "aui-read__line");
          r.append(
            el(doc, "span", "aui-read__lineno", String(st + index)),
            el(doc, "span", "aui-read__content", text),
          );
          return r;
        }),
      );
      const gap = sliced.totalLines - 2 * count;
      if (gap > 0)
        viewport.insertBefore(
          el(doc, "div", "aui-read__gap", formatRemaining(gap)),
          viewport.children[count]!,
        );
      updateFoldButton(omit);
    } else if (
      presentation.kind === "search" &&
      presentation.fileGroups?.length
    ) {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      titleEl.textContent = presentation.glob
        ? `${presentation.query} (${presentation.glob})`
        : presentation.query;
      const rows: (readonly [string, string])[] = [];
      let total = 0;
      for (const fg of presentation.fileGroups) {
        total += Math.max(1, fg.matches.length);
        if (rows.length >= rowLimit) continue;
        if (!fg.matches.length) rows.push([fg.path, ""]);
        else
          for (const m of fg.matches.slice(0, rowLimit - rows.length))
            rows.push([
              m.line !== undefined ? `${fg.path}:${m.line}` : fg.path,
              m.preview,
            ]);
      }
      const ul = el(doc, "ul", "aui-tool-list");
      for (const [loc, pv] of rows) {
        const li = el(doc, "li", "aui-tool-list__item");
        li.append(el(doc, "span", "aui-tool-list__path", loc));
        if (pv) li.append(el(doc, "span", undefined, pv));
        ul.append(li);
      }
      viewport.replaceChildren(ul);
      updateRowLimitButton(total);
    } else if (presentation.kind === "web" && presentation.citations?.length) {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      titleEl.textContent = `${presentation.mode}: ${presentation.queryOrUrl}`;
      const ul = el(doc, "ul", "aui-tool-list");
      for (const r of presentation.citations.slice(0, rowLimit)) {
        const li = el(doc, "li", "aui-tool-list__item");
        if (isAllowedToolUri(r.url, doc)) {
          const a = el(doc, "a", undefined, r.title || r.url);
          a.href = r.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          li.append(a);
        } else li.append(el(doc, "span", undefined, r.title || r.url));
        if (r.snippet) li.append(el(doc, "span", undefined, r.snippet));
        ul.append(li);
      }
      viewport.replaceChildren(ul);
      updateRowLimitButton(presentation.citations.length);
    } else if (presentation.kind === "code") {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      viewport.dataset["codeViewport"] = "true";
      titleEl.textContent = presentation.language || "code";
      viewport.textContent = presentation.code;
      more.hidden = true;
      more.removeAttribute("aria-expanded");
    } else {
      viewport.hidden = false;
      terminalEmpty.hidden = true;
      titleEl.textContent =
        presentation.kind === "search"
          ? presentation.glob
            ? `${presentation.query} (${presentation.glob})`
            : presentation.query
          : presentation.kind === "web"
            ? `${presentation.mode}: ${presentation.queryOrUrl}`
            : (item.locations[0] ?? item.title);
      const raw =
        presentation.kind === "question"
          ? presentation.questions
              .map(
                (q) =>
                  `${q.question}: ${q.redacted ? "[REDACTED]" : (q.answerSummary ?? "")}`,
              )
              .join("\n")
          : `${truncationMarker}${item.outputText}`;
      viewport.textContent = raw;
      more.hidden = true;
      more.removeAttribute("aria-expanded");
    }

    root.hidden = !(
      copyText ||
      item.outputText ||
      (terminal && (presentation.command || item.title)) ||
      presentation.kind === "diff" ||
      (presentation.kind === "code" && presentation.code) ||
      (presentation.kind === "search" && presentation.fileGroups?.length) ||
      (presentation.kind === "web" && presentation.citations?.length) ||
      (presentation.kind === "question" && presentation.questions.length > 0)
    );
  };

  render(options.item);
  return {
    element: root,
    update: render,
    destroy() {
      destroyCopy();
      destroyIoCopy();
    },
  };
}
