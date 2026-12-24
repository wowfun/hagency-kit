import { bindCopyFeedback } from "./button.js";
import { setButtonIcon } from "./icons.js";
import { getOwnerDocument, type Destroyable } from "@pretty-aui/core/dom";
import {
  StreamingMarkdownBuffer,
  type MarkdownBlock,
  type MarkdownInlineToken,
  type MarkdownPatch,
} from "@pretty-aui/session/markdown";

export interface CodeBlockLabels {
  readonly copy?: string;
  readonly copied?: string;
  readonly wrap?: string;
  readonly unwrap?: string;
  readonly taskFallback?: string;
  readonly openFileLink?: (label: string) => string;
}

export interface MarkdownDelegateContext {
  readonly doc: Document;
  readonly signal: AbortSignal;
}

export interface MarkdownRenderDelegates {
  readonly highlightCode?: (
    code: string,
    language: string,
    ctx: MarkdownDelegateContext,
  ) => Node | Promise<Node | null> | null;
  readonly renderMath?: (
    tex: string,
    displayMode: boolean,
    ctx: MarkdownDelegateContext,
  ) => Node | Promise<Node | null> | null;
  readonly onOpenFile?: (uri: string) => void;
  readonly isWorkspacePath?: (candidate: string) => boolean;
}

export interface MountedCodeBlock {
  destroy(): void;
  readonly element: HTMLElement;
  readonly codeElement: HTMLElement;
  readonly codeTextNode: Text;
  appendCode(delta: string): void;
  setCode(code: string): void;
  setLanguage(language: string): void;
  getLanguage(): string;
  getRawCode(): string;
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

export function createCodeBlock(options: {
  readonly doc?: Document;
  readonly language?: string;
  readonly initialCode?: string;
  readonly allowWrapToggle?: boolean;
  readonly labels?: CodeBlockLabels;
}): MountedCodeBlock {
  const doc = options.doc ?? document;
  let currentLanguage = options.language ?? "";
  const wrapper = el(doc, "div", "aui-code-block");
  if (currentLanguage) wrapper.dataset["language"] = currentLanguage;
  const toolbar = el(doc, "div", "aui-code-block__toolbar");
  const lang = el(doc, "span", "aui-code-block__lang", currentLanguage);
  lang.hidden = !currentLanguage;

  const actions = el(doc, "div", "aui-code-block__actions");
  if (options.allowWrapToggle) {
    const wl = options.labels?.wrap ?? "Wrap";
    const ul = options.labels?.unwrap ?? "No wrap";
    const wb = el(doc, "button", "aui-btn aui-btn--ghost", wl);
    wb.type = "button";
    wb.addEventListener("click", () => {
      const next = wrapper.dataset["wrap"] !== "true";
      wrapper.dataset["wrap"] = String(next);
      wb.textContent = next ? ul : wl;
    });
    actions.append(wb);
  }

  const copyButton = el(
    doc,
    "button",
    "aui-btn aui-btn--ghost aui-btn--quiet-icon",
  );
  copyButton.type = "button";
  const renderCopy = (copied: boolean) => {
    setButtonIcon(
      copyButton,
      copied ? "check" : "copy",
      copied
        ? (options.labels?.copied ?? "Copied")
        : (options.labels?.copy ?? "Copy"),
    );
  };
  renderCopy(false);
  actions.append(copyButton);

  const pre = el(doc, "pre");
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.setAttribute(
    "aria-label",
    currentLanguage ? `${currentLanguage} code` : "Code block",
  );

  const codeElement = el(
    doc,
    "code",
    currentLanguage ? `language-${currentLanguage}` : "",
  );
  let rawCode = options.initialCode ?? "";
  const codeTextNode = doc.createTextNode(rawCode);
  codeElement.append(codeTextNode);
  pre.append(codeElement);

  const destroy = bindCopyFeedback(
    copyButton,
    () => rawCode,
    false,
    options.labels,
    renderCopy,
  );

  toolbar.append(lang, actions);
  wrapper.append(toolbar, pre);

  const syncPlain = () => {
    if (
      codeElement.firstChild !== codeTextNode ||
      codeElement.childNodes.length !== 1
    )
      codeElement.replaceChildren(codeTextNode);
  };

  return {
    destroy,
    element: wrapper,
    codeElement,
    codeTextNode,
    appendCode(d) {
      rawCode += d;
      if (codeElement.firstChild !== codeTextNode) {
        codeTextNode.data = rawCode;
        codeElement.replaceChildren(codeTextNode);
      } else codeTextNode.appendData(d);
    },
    setCode(c) {
      rawCode = c;
      codeTextNode.data = c;
      syncPlain();
    },
    setLanguage(nextLang) {
      if (nextLang === currentLanguage) return;
      currentLanguage = nextLang;
      lang.textContent = nextLang;
      lang.hidden = !nextLang;
      if (nextLang) {
        wrapper.dataset["language"] = nextLang;
      } else {
        delete wrapper.dataset["language"];
      }
      pre.setAttribute(
        "aria-label",
        nextLang ? `${nextLang} code` : "Code block",
      );
      codeElement.className = nextLang ? `language-${nextLang}` : "";
    },
    getLanguage: () => currentLanguage,
    getRawCode: () => rawCode,
  };
}

export interface MarkdownHostBridge {
  openExternalUrl?(url: string): unknown;
  openAuxFilePane?(uri: string): unknown;
}

export interface MarkdownDomViewOptions {
  readonly container: HTMLElement;
  readonly host?: MarkdownHostBridge;
  readonly onOpenFile?: (uri: string) => void;
  readonly isWorkspacePath?: (candidate: string) => boolean;
  readonly labels?: CodeBlockLabels;
  readonly enableWikilinks?: boolean;
  readonly enableMath?: boolean;
  readonly delegates?: MarkdownRenderDelegates;
  readonly resolveWikilinkHref?: (target: string) => {
    readonly href: string;
    readonly noteId?: string;
  };
}

export interface MarkdownDomView extends Destroyable {
  updateText(
    fullText: string,
    finalized: boolean,
    contentRevision?: number,
  ): void;
  reset(): void;
}

interface RenderedBlock {
  el: HTMLElement;
  finalized: boolean;
  inlineTokens?: MarkdownInlineToken[];
  codeBlock?: MountedCodeBlock;
  lang?: string;
  tableBody?: HTMLTableSectionElement;
  alignments?: readonly ("left" | "center" | "right" | null)[];
  pendingRow?: HTMLTableRowElement | null;
  ordered?: boolean;
  start?: number;
  itemCount?: number;
}

export function createMarkdownDomView(
  options: MarkdownDomViewOptions,
): MarkdownDomView {
  const { container } = options;
  const doc = getOwnerDocument(container);
  container.classList.add("aui-md");

  const onOpenFile =
    options.delegates?.onOpenFile ??
    options.onOpenFile ??
    (options.host?.openAuxFilePane
      ? (uri: string) => void options.host?.openAuxFilePane?.(uri)
      : undefined);
  const isWorkspacePath =
    options.delegates?.isWorkspacePath ?? options.isWorkspacePath;
  const highlightCode = options.delegates?.highlightCode;
  const renderMath = options.delegates?.renderMath;

  const createBuffer = () =>
    new StreamingMarkdownBuffer({
      enableWikilinks: options.enableWikilinks ?? false,
      enableFileLinks: onOpenFile !== undefined,
      enableMath: options.enableMath ?? true,
      ...(isWorkspacePath ? { isWorkspacePath: isWorkspacePath } : {}),
    });

  let abort = new AbortController();
  let buffer = createBuffer();
  let consumed = 0;
  let finished = false;
  let previousText = "";
  let previousRevision: number | undefined;
  const blocks = new Map<string, RenderedBlock>();

  const onCopy = (ev: ClipboardEvent) => {
    const selection = doc.defaultView?.getSelection();
    if (
      !selection ||
      !ev.clipboardData ||
      !selection.rangeCount ||
      selection.isCollapsed
    )
      return;
    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return;
    const frag = range.cloneContents();
    const nodes = frag.querySelectorAll<HTMLElement>("[data-tex]");
    if (!nodes.length) return;
    for (const n of nodes) {
      const t = n.dataset["tex"] ?? "";
      n.textContent = n.dataset["display"] === "true" ? `$$${t}$$` : `$${t}$`;
    }
    ev.clipboardData.setData("text/plain", frag.textContent ?? "");
    ev.preventDefault();
  };
  container.addEventListener("copy", onCopy);

  const applyDelegateResult = (
    res: Node | Promise<Node | null> | null,
    sig: AbortSignal,
    fn: (n: Node, async: boolean) => void,
  ) => {
    if (!res) return;
    if (res instanceof Promise) {
      void res
        .then((n) => {
          if (!sig.aborted && n) fn(n, true);
        })
        .catch(() => undefined);
    } else if (!sig.aborted) fn(res, false);
  };

  const setMath = (
    host: HTMLElement,
    tex: string,
    disp: boolean,
    run: boolean,
  ) => {
    host.dataset["tex"] = tex;
    host.dataset["display"] = String(disp);
    host.textContent = tex;
    if (run && renderMath) {
      const signal = abort.signal;
      applyDelegateResult(
        renderMath(tex, disp, { doc, signal }),
        signal,
        (n, a) => {
          if (!a || host.isConnected) host.replaceChildren(n);
        },
      );
    }
  };

  const onCodeFinalized = (codeBlock: MountedCodeBlock, lang: string) => {
    if (!highlightCode) return;
    const signal = abort.signal;
    const raw = codeBlock.getRawCode();
    applyDelegateResult(
      highlightCode(raw, lang, { doc, signal }),
      signal,
      (n, a) => {
        if (
          (!a || codeBlock.element.isConnected) &&
          codeBlock.getRawCode() === raw
        )
          codeBlock.codeElement.replaceChildren(n);
      },
    );
  };

  const inlines = (parent: Element, tokens: readonly MarkdownInlineToken[]) => {
    for (const t of tokens) {
      if (t.type === "text") parent.append(t.text);
      else if (t.type === "file-link" && onOpenFile) {
        const b = el(doc, "button", "aui-md__file-link", t.label);
        b.type = "button";
        b.setAttribute(
          "aria-label",
          options.labels?.openFileLink
            ? options.labels.openFileLink(t.label)
            : `Open ${t.label}`,
        );
        b.addEventListener("click", () => onOpenFile(t.uri));
        parent.append(b);
      } else if (t.type === "file-link") parent.append(t.label);
      else if (t.type === "code")
        parent.append(el(doc, "code", undefined, t.text));
      else if (t.type === "math-inline") {
        const disp = Boolean(t.display);
        const m = el(doc, disp ? "div" : "span", "aui-md__math-inline");
        setMath(m, t.tex, disp, true);
        parent.append(m);
      } else if (t.type === "br") parent.append(el(doc, "br"));
      else if (t.type === "strong" || t.type === "em" || t.type === "del") {
        const n = el(doc, t.type);
        inlines(n, t.children);
        parent.append(n);
      } else if (t.type === "link") {
        const a = el(doc, "a", undefined, t.label);
        a.href = t.href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        if (options.host?.openExternalUrl) {
          a.addEventListener("click", (e) => {
            e.preventDefault();
            void options.host?.openExternalUrl?.(t.href);
          });
        }
        parent.append(a);
      } else if (t.type === "wikilink") {
        const r = options.resolveWikilinkHref?.(t.target);
        const a = el(doc, "a", "website-link", t.display ?? t.target);
        a.href = r?.href ?? `#${encodeURIComponent(t.target)}`;
        a.dataset["wikilink"] = t.target;
        if (r?.noteId) a.dataset["noteId"] = r.noteId;
        parent.append(a);
      }
    }
  };

  const createTableRow = (
    cells: readonly (readonly MarkdownInlineToken[])[],
    alignments: readonly ("left" | "center" | "right" | null)[],
    head: boolean,
  ) => {
    const tr = el(doc, "tr");
    for (let c = 0; c < cells.length; c += 1) {
      const td = el(doc, head ? "th" : "td");
      if (head) td.setAttribute("scope", "col");
      const align = alignments[c];
      if (align) td.dataset["align"] = align;
      inlines(td, cells[c] ?? []);
      tr.append(td);
    }
    return tr;
  };

  const createListItem = (it: {
    readonly inlines: readonly MarkdownInlineToken[];
  }) => {
    const li = el(doc, "li");
    const f = it.inlines[0];
    const tm =
      f?.type === "text" ? /^\[([ xX])\](?:[ \t]+|$)/.exec(f.text) : null;
    if (tm && f?.type === "text") {
      const checkbox = el(doc, "input");
      checkbox.type = "checkbox";
      checkbox.disabled = true;
      checkbox.checked = (tm[1] ?? "").toLowerCase() === "x";
      li.append(checkbox, " ", f.text.slice(tm[0].length));
      inlines(li, it.inlines.slice(1));
      checkbox.setAttribute(
        "aria-label",
        (li.textContent ?? "").trim() ||
          (options.labels?.taskFallback ?? "Task"),
      );
    } else inlines(li, it.inlines);
    return li;
  };

  const renderBlock = (
    b: MarkdownBlock,
    finalized: boolean,
  ): Omit<RenderedBlock, "finalized"> => {
    if (
      b.type === "heading" ||
      b.type === "paragraph" ||
      b.type === "blockquote"
    ) {
      const node = doc.createElement(
        b.type === "heading"
          ? `h${b.level}`
          : b.type === "paragraph"
            ? "p"
            : "blockquote",
      );
      inlines(node, b.inlines);
      return { el: node, inlineTokens: [...b.inlines] };
    }
    if (b.type === "hr") return { el: el(doc, "hr") };
    if (b.type === "list") {
      const list = el(doc, b.ordered ? "ol" : "ul");
      if (b.ordered && b.start !== 1)
        (list as HTMLOListElement).start = b.start;
      for (const it of b.items) list.append(createListItem(it));
      return {
        el: list,
        ordered: b.ordered,
        ...(b.ordered ? { start: b.start } : {}),
        itemCount: b.items.length,
      };
    }
    if (b.type === "math-block") {
      const mb = el(doc, "div", "aui-md__math-block");
      setMath(mb, b.tex, true, finalized);
      return { el: mb };
    }
    if (b.type === "code") {
      const codeBlock = createCodeBlock({
        doc,
        language: b.language,
        initialCode: b.code,
        ...(options.labels ? { labels: options.labels } : {}),
      });
      if (finalized) onCodeFinalized(codeBlock, b.language);
      return { el: codeBlock.element, codeBlock, lang: b.language };
    }
    const wrap = el(doc, "div", "aui-md__table-wrap");
    const tbl = el(doc, "table");
    const thead = el(doc, "thead");
    thead.append(createTableRow(b.headers, b.alignments, true));
    const tableBody = el(doc, "tbody");
    for (const r of b.rows)
      tableBody.append(createTableRow(r, b.alignments, false));
    const pendingRow = b.pendingRow
      ? createTableRow(b.pendingRow, b.alignments, false)
      : null;
    if (pendingRow) tableBody.append(pendingRow);
    tbl.append(thead, tableBody);
    wrap.append(tbl);
    return { el: wrap, tableBody, alignments: b.alignments, pendingRow };
  };

  const setPendingRow = (
    rec: RenderedBlock,
    cells: readonly (readonly MarkdownInlineToken[])[] | null | undefined,
  ) => {
    if (!rec.tableBody) return;
    rec.pendingRow?.remove();
    rec.pendingRow = cells
      ? createTableRow(cells, rec.alignments ?? [], false)
      : null;
    if (rec.pendingRow) rec.tableBody.append(rec.pendingRow);
  };

  const apply = (patches: readonly MarkdownPatch[]) => {
    for (let i = 0; i < patches.length; i += 1) {
      const p = patches[i];
      if (!p) continue;
      const nx = patches[i + 1];
      if (
        p.op === "upsert-block" &&
        (nx?.op === "upsert-block" || nx?.op === "commit-block") &&
        p.block.id === nx.block.id
      )
        continue;
      if (p.op === "append-code")
        blocks.get(p.blockId)?.codeBlock?.appendCode(p.textDelta);
      else if (p.op === "append-table-row") {
        const rec = blocks.get(p.blockId);
        if (rec?.tableBody) {
          setPendingRow(rec, null);
          rec.tableBody.append(
            createTableRow(p.cells, rec.alignments ?? [], false),
          );
        }
      } else if (p.op === "set-table-pending-row") {
        const rec = blocks.get(p.blockId);
        if (rec) setPendingRow(rec, p.cells);
      } else {
        const id = p.op === "commit-block" ? p.blockId : p.block.id;
        const finalized = p.op === "commit-block";
        const ex = blocks.get(id);
        if (ex?.finalized) continue;
        if (
          ex &&
          ((p.block.type === "code" && ex.codeBlock) ||
            (p.block.type === "table" && ex.tableBody))
        ) {
          if (p.block.type === "table") {
            setPendingRow(ex, !finalized ? p.block.pendingRow : null);
          } else if (p.block.type === "code" && ex.codeBlock) {
            if (p.block.language !== ex.lang) {
              ex.lang = p.block.language;
              ex.codeBlock.setLanguage(p.block.language);
            }
            const curRaw = ex.codeBlock.getRawCode();
            if (p.block.code !== curRaw) {
              if (p.block.code.startsWith(curRaw)) {
                ex.codeBlock.appendCode(p.block.code.slice(curRaw.length));
              } else {
                ex.codeBlock.setCode(p.block.code);
              }
            }
            if (finalized) {
              onCodeFinalized(ex.codeBlock, p.block.language);
            }
          }
          if (finalized) ex.finalized = true;
          continue;
        }
        if (
          ex &&
          p.block.type === "list" &&
          ex.ordered === p.block.ordered &&
          (!p.block.ordered || ex.start === p.block.start) &&
          typeof ex.itemCount === "number" &&
          p.block.items.length >= ex.itemCount
        ) {
          if (ex.itemCount > 0 && ex.el.lastElementChild) {
            const last = p.block.items[ex.itemCount - 1];
            if (last) ex.el.lastElementChild.replaceWith(createListItem(last));
          }
          for (let j = ex.itemCount; j < p.block.items.length; j += 1) {
            const item = p.block.items[j];
            if (item) ex.el.append(createListItem(item));
          }
          ex.itemCount = p.block.items.length;
          if (finalized) ex.finalized = true;
          continue;
        }
        const block = p.block;
        if (
          ex?.inlineTokens &&
          (block.type === "paragraph" ||
            block.type === "heading" ||
            block.type === "blockquote")
        ) {
          const tag =
            block.type === "heading"
              ? `h${block.level}`
              : block.type === "paragraph"
                ? "p"
                : "blockquote";
          if (ex.el.localName === tag) {
            const tokens = ex.inlineTokens;
            let prefix = 0;
            while (
              prefix < tokens.length &&
              tokens[prefix] === block.inlines[prefix]
            )
              prefix++;
            while (tokens.length > prefix) {
              ex.el.lastChild?.remove();
              tokens.pop();
            }
            const suffix = block.inlines.slice(prefix);
            inlines(ex.el, suffix);
            for (const token of suffix) tokens.push(token);
            ex.finalized = finalized;
            continue;
          }
        }
        const built = renderBlock(p.block, finalized);
        ex?.codeBlock?.destroy();
        ex ? ex.el.replaceWith(built.el) : container.append(built.el);
        blocks.set(id, { ...built, finalized });
      }
    }
  };

  const reset = () => {
    abort.abort();
    abort = new AbortController();
    buffer = createBuffer();
    consumed = 0;
    finished = false;
    previousText = "";
    previousRevision = undefined;
    for (const rec of blocks.values()) rec.codeBlock?.destroy();
    blocks.clear();
    container.replaceChildren();
  };

  return {
    reset,
    destroy() {
      abort.abort();
      container.removeEventListener("copy", onCopy);
      for (const rec of blocks.values()) rec.codeBlock?.destroy();
      blocks.clear();
      container.replaceChildren();
    },
    updateText(text, finalized, rev) {
      if (
        (rev !== previousRevision &&
          (previousRevision !== undefined ||
            (rev !== undefined && consumed > 0))) ||
        (rev === undefined && consumed > 0 && !text.startsWith(previousText)) ||
        text.length < consumed ||
        (finished && (!finalized || text.length !== consumed))
      )
        reset();
      previousRevision = rev;
      if (rev === undefined) previousText = text;
      let patches =
        text.length > consumed ? buffer.append(text.slice(consumed)) : [];
      consumed = text.length;
      if (finalized && !finished) {
        finished = true;
        patches = patches.concat(buffer.finish());
      }
      if (patches.length) apply(patches);
    },
  };
}
