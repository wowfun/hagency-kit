import {
  createChoiceModel,
  type ChoiceMode,
  type ChoiceModel,
  type ChoiceSnapshot,
} from "@pretty-aui/core/controls";
import {
  DisposeBag,
  getOwnerDocument,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { createRovingFocus } from "@pretty-aui/core/focus";

export interface ChoiceOptionItem {
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly description?: string;
}

export interface MountChoiceGridOptions {
  readonly container: HTMLElement;
  readonly ariaLabel: string;
  readonly mode?: ChoiceMode;
  readonly activationMode?: "automatic" | "manual";
  readonly options: readonly ChoiceOptionItem[];
  readonly selected?: string;
  readonly initialSelected?: readonly string[];
  readonly maxSelections?: number;
  readonly onSelect?: (id: string) => void;
  readonly onChange?: (snapshot: ChoiceSnapshot) => void;
}

export interface MountedChoiceGrid extends Destroyable {
  readonly model: ChoiceModel;
  update(options: readonly ChoiceOptionItem[], selected?: string): void;
  setSelected(selected: string): void;
}

export function mountChoiceGrid(
  options: MountChoiceGridOptions,
): MountedChoiceGrid {
  const { container } = options;
  const doc = getOwnerDocument(container);
  const bag = new DisposeBag();
  const mode: ChoiceMode = options.mode ?? "single";

  container.classList.add("aui-root", "aui-choice-grid");
  container.setAttribute("role", mode === "single" ? "radiogroup" : "group");
  container.setAttribute("aria-label", options.ariaLabel);

  const resolvedInitial =
    options.initialSelected ??
    (options.selected !== undefined ? [options.selected] : undefined);

  const model = createChoiceModel({
    mode,
    optionIds: options.options.map((o) => o.id),
    ...(resolvedInitial !== undefined
      ? { initialSelected: resolvedInitial }
      : {}),
    ...(options.maxSelections !== undefined
      ? { maxSelections: options.maxSelections }
      : {}),
  });
  bag.add(model);

  const itemEls = new Map<
    string,
    {
      btn: HTMLButtonElement;
      title: HTMLSpanElement;
      desc: HTMLSpanElement;
      badge: HTMLSpanElement;
    }
  >();
  container.replaceChildren();

  const createItemEntry = (opt: ChoiceOptionItem) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "aui-choice-grid__item";
    btn.dataset["choiceId"] = opt.id;
    btn.setAttribute("role", mode === "single" ? "radio" : "checkbox");
    btn.disabled = Boolean(opt.disabled);

    const title = doc.createElement("span");
    title.className = "aui-choice-grid__title";
    title.textContent = opt.label;

    const desc = doc.createElement("span");
    desc.className = "aui-choice-grid__desc";
    const descText = opt.description ?? "";
    desc.textContent = descText;
    desc.hidden = !descText;

    const badge = doc.createElement("span");
    badge.className = "aui-badge";
    badge.hidden = true;

    btn.append(title, desc, badge);
    const id = opt.id;
    btn.addEventListener("click", () => {
      if (bag.isDestroyed || btn.disabled) return;
      if (mode === "single") {
        model.select(id);
      } else {
        model.toggle(id);
      }
      options.onSelect?.(id);
    });
    return { btn, title, desc, badge };
  };

  for (const opt of options.options) {
    const entry = createItemEntry(opt);
    container.appendChild(entry.btn);
    itemEls.set(opt.id, entry);
  }

  const roving = createRovingFocus({
    container,
    getItems: () =>
      Array.from(itemEls.values(), (e) => e.btn).filter((b) => !b.disabled),
    orientation: "both",
    onActiveItemChange: (el) => {
      if (mode === "single" && options.activationMode !== "manual") {
        const id = el.dataset["choiceId"];
        if (id && !model.isSelected(id)) {
          model.select(id);
          options.onSelect?.(id);
        }
      }
    },
  });
  bag.add(roving);

  let suppressNotify = false;
  const syncDom = (snap: ChoiceSnapshot) => {
    for (const [id, entry] of itemEls) {
      const sel = model.isSelected(id);
      const rank = model.getRank(id);
      entry.btn.setAttribute("aria-checked", String(sel));
      entry.btn.dataset["selected"] = String(sel);
      if (rank !== null) {
        entry.badge.hidden = false;
        entry.badge.textContent = `#${rank}`;
      } else {
        entry.badge.hidden = true;
      }
    }
    if (mode === "single") {
      const firstSel = snap.selected[0];
      const activeBtn = firstSel ? itemEls.get(firstSel)?.btn : undefined;
      roving.syncTabStops(
        activeBtn && !activeBtn.disabled ? activeBtn : undefined,
      );
    }
  };

  syncDom(model.getSnapshot());
  bag.add(
    model.subscribe((snap) => {
      syncDom(snap);
      if (!suppressNotify) {
        options.onChange?.(snap);
      }
    }),
  );

  const setSelected = (nextSelected: string) => {
    suppressNotify = true;
    try {
      model.select(nextSelected);
    } finally {
      suppressNotify = false;
    }
    syncDom(model.getSnapshot());
  };

  return {
    model,
    update(nextOptions, nextSelected) {
      const prevIds = [...itemEls.keys()];
      const nextIds = nextOptions.map((o) => o.id);
      const sameIds =
        prevIds.length === nextIds.length &&
        prevIds.every((id, idx) => id === nextIds[idx]);

      if (!sameIds) {
        const nextIdSet = new Set(nextIds);
        for (const [id, entry] of itemEls) {
          if (!nextIdSet.has(id)) {
            entry.btn.remove();
            itemEls.delete(id);
          }
        }
        const orderedEntries = nextOptions.map((opt) => ({
          id: opt.id,
          entry: itemEls.get(opt.id) ?? createItemEntry(opt),
        }));
        itemEls.clear();
        let cursor = container.firstElementChild;
        for (const { id, entry } of orderedEntries) {
          itemEls.set(id, entry);
          if (cursor !== entry.btn) {
            container.insertBefore(entry.btn, cursor);
          } else {
            cursor = entry.btn.nextElementSibling;
          }
        }
        suppressNotify = true;
        try {
          model.setOptions(nextIds);
        } finally {
          suppressNotify = false;
        }
      }

      for (const opt of nextOptions) {
        const entry = itemEls.get(opt.id);
        if (!entry) continue;
        entry.btn.disabled = Boolean(opt.disabled);
        if (entry.title.textContent !== opt.label) {
          entry.title.textContent = opt.label;
        }
        const descText = opt.description ?? "";
        entry.desc.hidden = !descText;
        if (entry.desc.textContent !== descText) {
          entry.desc.textContent = descText;
        }
      }
      if (nextSelected !== undefined) {
        setSelected(nextSelected);
      } else {
        syncDom(model.getSnapshot());
        if (mode !== "single") {
          roving.syncTabStops();
        }
      }
    },
    setSelected,
    destroy: () => bag.destroy(),
  };
}
