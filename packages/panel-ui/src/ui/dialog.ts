import {
  bindNativeDialog,
  type DialogBehaviorHandle,
  type NativeDialogBehaviorOptions,
} from "@pretty-aui/core/native-dialog";
import { getDialogRoot, getOwnerDocument } from "@pretty-aui/core/dom";

export interface DialogLabels {
  readonly close?: string;
}

export interface CreateDialogOptions extends Omit<
  NativeDialogBehaviorOptions,
  "dialog" | "contentHost"
> {
  readonly doc?: Document;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly labels?: DialogLabels;
  readonly className?: string;
  /** Explicit parent for the `<dialog>`; defaults to the opener's shadow root or document body. */
  readonly overlayParent?: ParentNode | null;
}

export interface MountedDialog {
  readonly element: HTMLDialogElement;
  readonly body: HTMLElement;
  readonly behavior: DialogBehaviorHandle;
  destroy(): void;
}

export interface ConfirmDialogAction {
  readonly id: string;
  readonly label: string;
  readonly tone?: "default" | "primary" | "danger";
  readonly isCancel?: boolean;
}

export interface CreateConfirmDialogOptions {
  readonly doc?: Document;
  /** Explicit parent for the reusable `<dialog>`; otherwise re-parents to each prompt opener's shadow root or document body before opening. */
  readonly overlayParent?: ParentNode | null;
  readonly title: string;
  readonly dialogClassName?: string;
  readonly textClassName?: string;
  readonly cancelValue: string;
  readonly actions: readonly ConfirmDialogAction[];
}

export interface MountedConfirmDialog {
  readonly element: HTMLDialogElement;
  readonly behavior: DialogBehaviorHandle;
  readonly messageEl: HTMLParagraphElement;
  getActionButton(id: string): HTMLButtonElement | null;
  prompt(params: {
    readonly message: string;
    readonly title?: string;
    readonly opener?: HTMLElement | null;
    readonly hiddenActions?: readonly string[];
  }): Promise<string>;
  close(reason?: "programmatic" | "selection"): void;
  destroy(): void;
}

let nextDialogTitleId = 1;

function createElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function mountDialog(
  dialog: HTMLDialogElement,
  options: Omit<NativeDialogBehaviorOptions, "dialog"> & {
    readonly ariaLabel?: string;
  } = {},
): DialogBehaviorHandle {
  const { ariaLabel, ...rest } = options;
  dialog.classList.add("aui-root", "aui-dialog");
  if (ariaLabel) {
    dialog.setAttribute("aria-label", ariaLabel);
  } else if (
    !dialog.hasAttribute("aria-label") &&
    !dialog.hasAttribute("aria-labelledby")
  ) {
    const heading = dialog.querySelector<HTMLElement>(
      ".aui-dialog__title,h1,h2,h3",
    );
    if (heading) {
      dialog.setAttribute(
        "aria-labelledby",
        (heading.id ||= `aui-dialog-title-${nextDialogTitleId++}`),
      );
    }
  }
  return bindNativeDialog({ ...rest, dialog });
}

export function createDialog(options: CreateDialogOptions = {}): MountedDialog {
  const {
    doc = getOwnerDocument(options.overlayParent ?? options.triggers?.[0]),
    title,
    labels,
    className,
    overlayParent,
    closeButtons: explicitCloseButtons = [],
    ...rest
  } = options;

  const dialog = createElement(doc, "dialog", className);
  const closeButtons = [...explicitCloseButtons];
  if (title) {
    const header = createElement(doc, "header", "aui-dialog__header");
    const closeButton = createElement(
      doc,
      "button",
      "aui-btn",
      labels?.close ?? "Close",
    );
    closeButton.type = "button";
    closeButtons.push(closeButton);
    header.append(
      createElement(doc, "h2", "aui-dialog__title", title),
      closeButton,
    );
    dialog.append(header);
  }
  const body = createElement(doc, "div", "aui-dialog__body");
  dialog.append(body);
  const resolveMountHost = (opener?: HTMLElement | null) =>
    getDialogRoot(
      opener?.isConnected
        ? opener
        : (options.triggers?.find((t) => t.isConnected) ?? doc),
      overlayParent,
    );
  resolveMountHost().appendChild(dialog);
  const behavior = mountDialog(dialog, {
    ...rest,
    resolveMountHost,
    contentHost: body,
    closeButtons,
  });
  return {
    element: dialog,
    body,
    behavior,
    destroy() {
      behavior.destroy();
      dialog.remove();
    },
  };
}

export function createConfirmDialog(
  options: CreateConfirmDialogOptions,
): MountedConfirmDialog {
  const doc = options.doc ?? getOwnerDocument(options.overlayParent);
  const dialog = createElement(
    doc,
    "dialog",
    options.dialogClassName
      ? `aui-dialog--confirm ${options.dialogClassName}`
      : "aui-dialog--confirm",
  );
  dialog.setAttribute("closedby", "any");

  const header = createElement(doc, "header", "aui-dialog__header");
  const titleEl = createElement(doc, "h2", "aui-dialog__title", options.title);
  header.appendChild(titleEl);

  const body = createElement(
    doc,
    "div",
    "aui-dialog__body aui-dialog__confirm-body",
  );
  const messageEl = createElement(
    doc,
    "p",
    options.textClassName
      ? `aui-dialog__confirm-text ${options.textClassName}`
      : "aui-dialog__confirm-text",
  );
  const actionsEl = createElement(doc, "div", "aui-dialog__confirm-actions");

  let pendingResolve: ((value: string) => void) | null = null;
  let destroyed = false;

  const settle = (value: string) => {
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve?.(value);
  };

  const closeButtons: HTMLButtonElement[] = [];
  const actionButtons = new Map<string, HTMLButtonElement>();
  let initialFocusBtn: HTMLButtonElement | undefined;
  const cleanups: Array<() => void> = [];

  for (const action of options.actions) {
    const btnClass =
      action.tone === "danger"
        ? "aui-btn aui-btn--danger"
        : action.tone === "primary"
          ? "aui-btn aui-btn--primary"
          : "aui-btn";
    const btn = createElement(doc, "button", btnClass, action.label);
    btn.type = "button";
    btn.dataset["confirmAction"] = action.id;
    actionButtons.set(action.id, btn);
    if (action.isCancel) {
      btn.autofocus = true;
      closeButtons.push(btn);
      if (!initialFocusBtn) initialFocusBtn = btn;
    } else {
      const onClick = () => {
        const resolve = pendingResolve;
        pendingResolve = null;
        behavior.close("selection");
        resolve?.(action.id);
      };
      btn.addEventListener("click", onClick);
      cleanups.push(() => btn.removeEventListener("click", onClick));
    }
    actionsEl.appendChild(btn);
  }

  body.append(messageEl, actionsEl);
  dialog.append(header, body);
  const resolveMountHost = (opener?: HTMLElement | null) =>
    getDialogRoot(opener?.isConnected ? opener : doc, options.overlayParent);
  resolveMountHost().appendChild(dialog);

  const behavior = mountDialog(dialog, {
    resolveMountHost,
    contentHost: body,
    closeButtons,
    closeOnBackdrop: true,
    closeOnEscape: true,
    ...(initialFocusBtn ? { initialFocus: initialFocusBtn } : {}),
    onOpenChange(isOpen) {
      if (!isOpen) {
        settle(options.cancelValue);
      }
    },
  });

  return {
    element: dialog,
    behavior,
    messageEl,
    getActionButton(id: string) {
      return actionButtons.get(id) ?? null;
    },
    prompt(params) {
      if (destroyed) return Promise.resolve(options.cancelValue);
      settle(options.cancelValue);
      if (behavior.isOpen) {
        behavior.close("programmatic");
      }
      const opener = params.opener?.isConnected ? params.opener : null;
      if (params.title !== undefined) {
        titleEl.textContent = params.title;
      }
      messageEl.textContent = params.message;
      const hiddenSet = params.hiddenActions
        ? new Set<string>(params.hiddenActions)
        : null;
      for (const [id, btn] of actionButtons) {
        btn.hidden = hiddenSet ? hiddenSet.has(id) : false;
      }
      return new Promise<string>((resolve) => {
        pendingResolve = resolve;
        behavior.open(opener);
      });
    },
    close(reason = "programmatic") {
      if (behavior.isOpen) {
        behavior.close(reason);
      }
      settle(options.cancelValue);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      settle(options.cancelValue);
      for (const fn of cleanups) fn();
      cleanups.length = 0;
      behavior.destroy();
      dialog.remove();
    },
  };
}
