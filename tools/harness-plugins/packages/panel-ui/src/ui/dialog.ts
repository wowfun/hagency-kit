import {
  bindNativeDialog,
  type DialogBehaviorHandle,
  type NativeDialogBehaviorOptions,
} from "@pretty-aui/core/native-dialog";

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
}

export interface MountedDialog {
  readonly element: HTMLDialogElement;
  readonly body: HTMLElement;
  readonly behavior: DialogBehaviorHandle;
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
    doc = document,
    title,
    labels,
    className,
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
  doc.body.append(dialog);
  const behavior = mountDialog(dialog, {
    ...rest,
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
