import { writeClipboard } from "@pretty-aui/core/controls";

function legacyDomCopy(text: string, doc: Document): boolean {
  if (!doc.body) return false;
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const previousFocus = active instanceof HTMLElement ? active : null;
  const textarea = doc.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.setProperty("position", "fixed");
  textarea.style.setProperty("inset-block-start", "0");
  textarea.style.setProperty("inset-inline-start", "-9999px");
  textarea.style.setProperty("opacity", "0");
  textarea.style.setProperty("pointer-events", "none");
  doc.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return Boolean(doc.execCommand?.("copy"));
  } catch {
    return false;
  } finally {
    textarea.remove();
    try {
      previousFocus?.focus({ preventScroll: true });
    } catch {
      // Ignore focus restoration failures on detached nodes.
    }
  }
}

export async function copyTextWithFallback(
  text: string,
  doc: Document = document,
): Promise<boolean> {
  if (await writeClipboard(text, doc)) return true;
  return legacyDomCopy(text, doc);
}

export type ButtonVariant = "default" | "primary" | "danger" | "ghost";

export interface CreateButtonOptions {
  readonly doc?: Document;
  readonly label: string;
  readonly variant?: ButtonVariant;
  readonly disabled?: boolean;
  readonly onClick?: (event: MouseEvent) => void;
}

export function createButton(options: CreateButtonOptions): HTMLButtonElement {
  const doc = options.doc ?? document;
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className =
    options.variant === "primary"
      ? "aui-btn aui-btn--primary"
      : options.variant === "danger"
        ? "aui-btn aui-btn--danger"
        : options.variant === "ghost"
          ? "aui-btn aui-btn--ghost"
          : "aui-btn";
  btn.textContent = options.label;
  if (options.disabled) btn.disabled = true;
  if (options.onClick) btn.addEventListener("click", options.onClick);
  return btn;
}

export function bindCopyFeedback(
  button: HTMLButtonElement,
  getText: () => string,
  stopPropagation = false,
  labels?: { readonly copy?: string; readonly copied?: string },
  render?: (copied: boolean) => void,
): () => void {
  const copyLabel = labels?.copy ?? button.textContent ?? "Copy";
  const copiedLabel = labels?.copied ?? "Copied";
  const applyState =
    render ??
    ((copied: boolean) => {
      button.textContent = copied ? copiedLabel : copyLabel;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const onClick = (event: MouseEvent) => {
    if (stopPropagation) event.stopPropagation();
    void copyTextWithFallback(getText(), button.ownerDocument ?? document).then(
      (copied) => {
        if (disposed || !copied) return;
        applyState(true);
        clearTimeout(timer);
        timer = setTimeout(() => {
          applyState(false);
        }, 1400);
      },
    );
  };
  button.addEventListener("click", onClick);
  return () => {
    disposed = true;
    clearTimeout(timer);
    button.removeEventListener("click", onClick);
  };
}
