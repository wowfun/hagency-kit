import { getOwnerDocument, getOverlayRoot } from "@pretty-aui/core/dom";
import {
  bindMenuBehavior,
  type MenuBehaviorHandle,
  type MenuBehaviorOptions,
} from "@pretty-aui/core/overlays";
import { createIcon } from "./icons.js";

export type MenuEntryDescriptor =
  | {
      readonly kind?: "action";
      readonly id: string;
      readonly label: string;
      readonly shortcut?: string;
      readonly disabled?: boolean;
      readonly checked?: boolean;
    }
  | {
      readonly kind: "link";
      readonly id: string;
      readonly label: string;
      readonly href: string;
    }
  | { readonly kind: "separator" };

export function mountMenu(options: MenuBehaviorOptions): MenuBehaviorHandle {
  options.menu.classList.add("aui-root", "aui-menu");
  if (options.backdrop || options.sheetOnCoarsePointer === false) {
    return bindMenuBehavior(options);
  }
  const doc = getOwnerDocument(options.menu);
  const backdrop = doc.createElement("div");
  backdrop.className = "aui-root aui-sheet-backdrop";
  backdrop.hidden = true;
  if (options.menu.parentNode) {
    options.menu.before(backdrop);
  } else {
    getOverlayRoot(options.trigger).appendChild(backdrop);
  }
  const behavior = bindMenuBehavior({ ...options, backdrop });
  return {
    get isOpen() {
      return behavior.isOpen;
    },
    open: behavior.open,
    close: behavior.close,
    toggle: behavior.toggle,
    destroy() {
      behavior.destroy();
      backdrop.remove();
    },
  };
}

export interface CreateMenuOptions extends Omit<
  MenuBehaviorOptions,
  "menu" | "onSelect" | "resolveMountHost"
> {
  readonly items: readonly MenuEntryDescriptor[];
  readonly onAction?: (id: string, element: HTMLElement) => void;
  /** Parent that owns the menu surface; defaults to the trigger's dialog, shadow root, or document body. */
  readonly overlayParent?: ParentNode | null;
}

export interface MountedMenu {
  readonly menu: HTMLElement;
  readonly behavior: MenuBehaviorHandle;
  destroy(): void;
}

export function createMenu(options: CreateMenuOptions): MountedMenu {
  const doc = getOwnerDocument(options.trigger);
  const menu = doc.createElement("div");
  menu.className = "aui-root aui-menu";
  menu.setAttribute("focusgroup", "menu nomemory");
  menu.hidden = true;

  for (const item of options.items) {
    if (item.kind === "separator") {
      const hr = doc.createElement("hr");
      hr.className = "aui-menu__separator";
      hr.setAttribute("aria-hidden", "true");
      menu.appendChild(hr);
      continue;
    }
    if (item.kind === "link") {
      const a = doc.createElement("a");
      a.className = "aui-menu__item";
      a.href = item.href;
      a.dataset["menuId"] = item.id;
      a.setAttribute("role", "menuitem");
      a.textContent = item.label;
      menu.appendChild(a);
      continue;
    }
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "aui-menu__item";
    btn.dataset["menuId"] = item.id;
    if (item.disabled) btn.disabled = true;
    if (item.checked !== undefined) {
      const labelSpan = doc.createElement("span");
      labelSpan.className = "aui-menu__label";
      labelSpan.textContent = item.label;
      btn.append(labelSpan, createIcon({ doc, name: "check", size: 14 }));
      btn.setAttribute("role", "menuitemcheckbox");
      btn.setAttribute("aria-checked", String(item.checked));
    } else if (item.shortcut) {
      const labelSpan = doc.createElement("span");
      labelSpan.className = "aui-menu__label";
      labelSpan.textContent = item.label;
      const shortcutSpan = doc.createElement("span");
      shortcutSpan.className = "aui-menu__shortcut";
      shortcutSpan.setAttribute("aria-hidden", "true");
      shortcutSpan.textContent = item.shortcut;
      btn.append(labelSpan, shortcutSpan);
      btn.setAttribute("role", "menuitem");
      const ariaShortcut = item.shortcut
        .replace(/⌘/g, "Meta+")
        .replace(/⌃/g, "Control+")
        .replace(/⌥/g, "Alt+")
        .replace(/⇧/g, "Shift+")
        .replace(/\bCtrl\+/gi, "Control+");
      btn.setAttribute("aria-keyshortcuts", ariaShortcut);
    } else {
      btn.textContent = item.label;
      btn.setAttribute("role", "menuitem");
    }
    menu.appendChild(btn);
  }

  const resolveMountHost = () =>
    getOverlayRoot(options.trigger, options.overlayParent);
  resolveMountHost().appendChild(menu);
  const behavior = mountMenu({
    ...options,
    menu,
    resolveMountHost,
    onSelect: (el) => {
      const id = el.dataset["menuId"];
      if (id) options.onAction?.(id, el);
    },
  });

  return {
    menu,
    behavior,
    destroy() {
      behavior.destroy();
      menu.remove();
    },
  };
}
