import {
  DisposeBag,
  getOwnerDocument,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { createRovingFocus } from "@pretty-aui/core/focus";

export interface SegmentedOptionItem<T extends string = string> {
  readonly value: T;
  readonly label: string;
}

export interface CreateSegmentedControlOptions<T extends string = string> {
  readonly container?: HTMLElement;
  readonly doc?: Document;
  readonly ariaLabel: string;
  readonly options: readonly SegmentedOptionItem<T>[];
  readonly value: T;
  readonly onChange?: (value: T) => void;
}

export interface MountedSegmentedControl<
  T extends string = string,
> extends Destroyable {
  readonly element: HTMLDivElement;
  getValue(): T;
  setValue(value: T): void;
}

export function createSegmentedControl<T extends string = string>(
  options: CreateSegmentedControlOptions<T>,
): MountedSegmentedControl<T> {
  const doc =
    options.doc ??
    (options.container ? getOwnerDocument(options.container) : document);
  const bag = new DisposeBag();

  const root = doc.createElement("div");
  root.className = "aui-segmented";
  root.setAttribute("role", "radiogroup");
  root.setAttribute("aria-label", options.ariaLabel);

  let currentValue: T = options.value;
  const buttons = new Map<T, HTMLButtonElement>();

  for (const item of options.options) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "aui-segmented__option";
    btn.setAttribute("role", "radio");
    btn.dataset["value"] = item.value;
    btn.textContent = item.label;
    bag.listen(btn, "click", () => {
      if (currentValue !== item.value) {
        syncSelection(item.value, true);
      }
    });
    buttons.set(item.value, btn);
    root.appendChild(btn);
  }

  const roving = createRovingFocus({
    container: root,
    getItems: () => [...buttons.values()],
    orientation: "horizontal",
    onActiveItemChange: (el) => {
      const val = el.dataset["value"] as T | undefined;
      if (val !== undefined && val !== currentValue && buttons.has(val)) {
        syncSelection(val, true);
      }
    },
  });
  bag.add(roving);

  const syncSelection = (next: T, notify: boolean): void => {
    currentValue = next;
    for (const [val, btn] of buttons) {
      const active = val === next;
      btn.setAttribute("aria-checked", String(active));
      btn.dataset["selected"] = String(active);
    }
    roving.syncTabStops(buttons.get(next));
    if (notify) options.onChange?.(next);
  };

  syncSelection(currentValue, false);
  if (options.container) {
    options.container.replaceChildren(root);
  }

  return {
    element: root,
    getValue: () => currentValue,
    setValue: (val: T) => {
      if (buttons.has(val) && val !== currentValue) {
        syncSelection(val, false);
      }
    },
    destroy: () => {
      bag.destroy();
      root.remove();
    },
  };
}
