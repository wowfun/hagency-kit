import {
  getActiveElementInScope,
  isComposingKeyEvent,
} from "@pretty-aui/core/dom";
import { bindPopoverBehavior } from "@pretty-aui/core/overlays";
import {
  groupSessionConfigModels,
  isSearchableModelCatalog,
} from "@pretty-aui/session/composer";
import type { SessionConfigOption } from "@pretty-aui/session/store";
import { createIcon } from "./icons.js";

export interface ModelPickerField {
  readonly config: SessionConfigOption;
  readonly label: string;
  readonly value: string;
  readonly isModel: boolean;
}

export function isModelConfigOption(
  cfg:
    | {
        readonly id?: string;
        readonly category?: string;
        readonly name?: string;
      }
    | null
    | undefined,
): boolean {
  return Boolean(
    cfg &&
    (cfg.category === "model" ||
      cfg.id === "model" ||
      /^model\b/i.test(cfg.name ?? "")),
  );
}

export interface ModelPickerLabels {
  readonly modelSettings?: string;
  readonly searchModels?: string;
  readonly noMatchingModels?: string;
  readonly loadingModels?: string;
}

export interface MountModelPickerOptions {
  readonly onOpen?: () => void | Promise<void>;
}

function samePickerCatalog(
  a: readonly ModelPickerField[],
  b: readonly ModelPickerField[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.config.id !== right.config.id ||
      left.label !== right.label ||
      left.isModel !== right.isModel ||
      Boolean(left.config.readOnly) !== Boolean(right.config.readOnly)
    ) {
      return false;
    }
    const lo = left.config.options ?? [];
    const ro = right.config.options ?? [];
    if (lo.length !== ro.length) return false;
    for (let j = 0; j < lo.length; j += 1) {
      if (
        lo[j]!.id !== ro[j]!.id ||
        lo[j]!.name !== ro[j]!.name ||
        lo[j]!.group !== ro[j]!.group ||
        lo[j]!.description !== ro[j]!.description
      ) {
        return false;
      }
    }
  }
  return true;
}

export function mountModelPicker(
  doc: Document,
  labels: ModelPickerLabels | undefined,
  choose: (id: string, value: string) => Promise<boolean>,
  options?: MountModelPickerOptions,
) {
  const element = doc.createElement("div");
  element.className = "aui-composer__model";
  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.className = "aui-btn aui-btn--ghost";
  trigger.setAttribute("aria-haspopup", "dialog");
  const name = doc.createElement("span"),
    effort = doc.createElement("small"),
    chevron = createIcon({ doc, name: "chevron-down", size: 12 });
  trigger.append(name, effort, chevron);
  const panel = doc.createElement("div");
  panel.className = "aui-root aui-popover aui-composer__model-fields";
  panel.setAttribute("role", "dialog");
  const title = labels?.modelSettings ?? "Model settings";
  panel.setAttribute("aria-label", title);
  panel.hidden = element.hidden = true;
  element.append(trigger, panel);

  let fields: readonly ModelPickerField[] = [];
  let currentId: string | undefined;
  let busy = false;
  let loading = false;
  let activeLoadPromise: Promise<void> | null = null;
  let query = "";
  let generation = 0;

  function triggerOnOpen() {
    if (!options?.onOpen || activeLoadPromise) return;
    let maybePromise: void | Promise<void>;
    try {
      maybePromise = options.onOpen();
    } catch {
      return;
    }
    if (
      maybePromise &&
      typeof (maybePromise as PromiseLike<void>).then === "function"
    ) {
      loading = true;
      panel.setAttribute("aria-busy", "true");
      const tracked = Promise.resolve(maybePromise).finally(() => {
        if (activeLoadPromise !== tracked) return;
        activeLoadPromise = null;
        loading = false;
        panel.setAttribute("aria-busy", String(busy));
        for (const el of Array.from(
          panel.querySelectorAll('[data-loading-models="true"]'),
        )) {
          el.remove();
        }
        panel
          .querySelector<HTMLElement>(".aui-picker-choices")
          ?.removeAttribute("aria-busy");
        if (overlay.isOpen) {
          overlay.updatePosition();
        }
      });
      activeLoadPromise = tracked;
    }
  }

  const overlay = bindPopoverBehavior({
    trigger,
    surface: panel,
    side: "top",
    align: "end",
    closeOnEscape: false,
    initialFocus: "none",
    onOpenChange(open) {
      generation++;
      currentId = undefined;
      query = "";
      if (open) {
        triggerOnOpen();
        showPane();
      }
    },
  });

  function buildGroups(field: ModelPickerField) {
    const choices = field.config.options ?? [];
    if (field.isModel) return groupSessionConfigModels(choices).groups;
    return [
      {
        provider: "",
        items: choices.map((item) => ({ ...item, shortName: item.name })),
      },
    ];
  }
  const catalog = new Map<string, ReturnType<typeof buildGroups>>();
  function groups(field: ModelPickerField) {
    let result = catalog.get(field.config.id);
    if (!result) {
      result = buildGroups(field);
      catalog.set(field.config.id, result);
    }
    return result;
  }
  function selection(field: ModelPickerField) {
    for (const group of groups(field)) {
      const match = group.items.find((item) => item.id === field.value);
      if (match) return match.shortName;
    }
    if (!field.isModel || !field.value) return field.value;
    const fallback = { id: field.value, name: field.value };
    return (
      groupSessionConfigModels([fallback]).groups[0]?.items[0]?.shortName ??
      field.value
    );
  }
  function row(label: string, action: () => void) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "aui-menu__item";
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
  }
  function showPane(focusId?: string) {
    const field = fields.find((item) => item.config.id === currentId);
    const active = getActiveElementInScope(panel);
    const prevSearch =
      active instanceof
        (doc.defaultView?.HTMLInputElement ?? HTMLInputElement) &&
      panel.contains(active) &&
      active.classList.contains("aui-picker-search")
        ? active
        : undefined;
    const prevSelStart = prevSearch?.selectionStart ?? null;
    const prevSelEnd = prevSearch?.selectionEnd ?? null;
    const prevSelDir = prevSearch?.selectionDirection ?? undefined;
    panel.replaceChildren();
    if (!field) {
      currentId = undefined;
      for (const entry of fields) {
        const isFieldReadOnly = Boolean(entry.config.readOnly);
        const button = row(entry.label, () => {
          if (isFieldReadOnly) return;
          currentId = entry.config.id;
          query = "";
          if (entry.isModel) triggerOnOpen();
          showPane();
        });
        button.dataset["field"] = entry.config.id;
        button.disabled = isFieldReadOnly;
        const value = doc.createElement("span");
        value.className = "aui-picker-value";
        value.textContent = selection(entry);
        button.append(value);
        if (!isFieldReadOnly) {
          button.append(createIcon({ doc, name: "chevron-right", size: 12 }));
        }
        panel.append(button);
      }
      if (loading) {
        const loadingRow = doc.createElement("div");
        loadingRow.className = "aui-picker-provider";
        loadingRow.dataset["loadingModels"] = "true";
        loadingRow.textContent = labels?.loadingModels ?? "Loading models…";
        panel.append(loadingRow);
      }
      (
        Array.from(panel.querySelectorAll("button")).find(
          (button) => button.dataset["field"] === focusId,
        ) ?? panel.querySelector("button")
      )?.focus();
      overlay.updatePosition();
      return;
    }

    const back = row(field.label, () => {
      currentId = undefined;
      showPane(field.config.id);
    });
    back.classList.add("aui-picker-back");
    back.prepend(createIcon({ doc, name: "chevron-right", size: 12 }));
    panel.append(back);
    const list = doc.createElement("div");
    list.className = "aui-picker-choices";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", field.label);
    const empty = doc.createElement("div");
    empty.className = "aui-picker-provider";
    empty.setAttribute("role", "status");
    empty.textContent = labels?.noMatchingModels ?? "No matching models";
    empty.hidden = true;
    const choices = groups(field);
    const syncOptionState = (
      button: HTMLButtonElement,
      isSelected: boolean,
    ) => {
      button.setAttribute("aria-selected", String(isSelected));
      if (busy) button.setAttribute("aria-disabled", "true");
      else button.removeAttribute("aria-disabled");
      const existingIcon = button.querySelector("svg");
      if (isSelected && !existingIcon) {
        button.append(createIcon({ doc, name: "check", size: 14 }));
      } else if (!isSelected && existingIcon) {
        existingIcon.remove();
      }
    };
    const indexed = choices.map((group) => ({
      provider: group.provider || (field.isModel ? field.label : ""),
      items: group.items.map((item) => ({
        item,
        term: [
          group.provider,
          item.id,
          item.name,
          item.shortName,
          item.description,
        ]
          .join(" ")
          .toLowerCase(),
      })),
    }));
    const buttons = new Map<string, HTMLButtonElement>();
    const draw = () => {
      const activeField =
        fields.find((item) => item.config.id === field.config.id) ?? field;
      list.replaceChildren();
      const term = query.trim().toLowerCase();
      for (const group of indexed) {
        const matches = group.items.filter((entry) =>
          entry.term.includes(term),
        );
        if (!matches.length) continue;
        const section = doc.createElement("div");
        if (group.provider) {
          const heading = doc.createElement("div");
          heading.className = "aui-picker-provider";
          heading.textContent = group.provider;
          section.setAttribute("role", "group");
          section.setAttribute("aria-label", heading.textContent);
          section.append(heading);
        }
        for (const { item } of matches) {
          const previous = buttons.get(item.id);
          if (previous) {
            syncOptionState(previous, item.id === activeField.value);
            section.append(previous);
            continue;
          }
          const button = row(item.shortName, async () => {
            if (busy) return;
            const opened = generation;
            if (
              (await choose(activeField.config.id, item.id)) &&
              opened === generation &&
              overlay.isOpen
            ) {
              overlay.close("close-button");
            }
          });
          const caption = doc.createElement("span");
          caption.className = "aui-picker-name";
          caption.textContent = item.shortName;
          button.replaceChildren(caption);
          button.dataset["value"] = item.id;
          button.setAttribute("role", "option");
          syncOptionState(button, item.id === activeField.value);
          if (item.description) button.title = item.description;
          buttons.set(item.id, button);
          section.append(button);
        }
        list.append(section);
      }
      const optionEls = Array.from(
        list.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
      );
      const activeOpt =
        optionEls.find((b) => b.dataset["value"] === focusId) ??
        optionEls.find((b) => b.getAttribute("aria-selected") === "true") ??
        optionEls[0];
      for (const opt of optionEls) {
        opt.tabIndex = opt === activeOpt ? 0 : -1;
      }
      const hasMatches = list.childElementCount > 0;
      list.hidden = !hasMatches;
      empty.hidden = hasMatches;
    };
    list.addEventListener("focusin", (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.tagName === "BUTTON" &&
        target.getAttribute("role") === "option"
      ) {
        for (const opt of Array.from(
          list.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
        )) {
          opt.tabIndex = opt === target ? 0 : -1;
        }
      }
    });
    let search: HTMLInputElement | undefined;
    if (
      field.isModel &&
      isSearchableModelCatalog(field.config.options?.length ?? 0)
    ) {
      search = prevSearch ?? doc.createElement("input");
      if (!prevSearch) {
        search.type = "search";
        search.className = "aui-input aui-picker-search";
        search.placeholder = labels?.searchModels ?? "Search models";
        search.setAttribute("aria-label", search.placeholder);
        search.value = query;
      }
      search.oninput = () => {
        query = search!.value;
        draw();
      };
      panel.append(search);
    }
    if (field.isModel && loading) {
      const loadingRow = doc.createElement("div");
      loadingRow.className = "aui-picker-provider";
      loadingRow.dataset["loadingModels"] = "true";
      loadingRow.textContent = labels?.loadingModels ?? "Loading models…";
      panel.append(loadingRow);
      list.setAttribute("aria-busy", "true");
    }
    panel.append(list, empty);
    draw();
    const rows = Array.from(list.querySelectorAll("button"));
    const focused = rows.find((item) => item.dataset["value"] === focusId);
    const focusTarget =
      (prevSearch && search ? search : undefined) ??
      focused ??
      search ??
      list.querySelector<HTMLElement>('[aria-selected="true"]') ??
      rows[0] ??
      back;
    if (getActiveElementInScope(panel) !== focusTarget) {
      focusTarget.focus({ preventScroll: true });
    }
    if (
      focusTarget === search &&
      prevSelStart !== null &&
      prevSelEnd !== null
    ) {
      try {
        search.setSelectionRange(prevSelStart, prevSelEnd, prevSelDir);
      } catch {
        // Ignore input types that reject selection ranges in legacy hosts.
      }
    }
    overlay.updatePosition();
  }

  function syncOpenPaneInPlace() {
    if (!currentId) {
      for (const entry of fields) {
        const btn = panel.querySelector<HTMLButtonElement>(
          `button[data-field="${CSS.escape(entry.config.id)}"]`,
        );
        const valEl = btn?.querySelector<HTMLElement>(".aui-picker-value");
        if (valEl) {
          const nextText = selection(entry);
          if (valEl.textContent !== nextText) valEl.textContent = nextText;
        }
      }
      return;
    }
    const activeField = fields.find((item) => item.config.id === currentId);
    if (!activeField) {
      showPane();
      return;
    }
    for (const btn of panel.querySelectorAll<HTMLButtonElement>(
      '[role="option"]',
    )) {
      const isSelected = btn.dataset["value"] === activeField.value;
      btn.setAttribute("aria-selected", String(isSelected));
      if (busy) btn.setAttribute("aria-disabled", "true");
      else btn.removeAttribute("aria-disabled");
      const existingIcon = btn.querySelector("svg");
      if (isSelected && !existingIcon) {
        btn.append(createIcon({ doc, name: "check", size: 14 }));
      } else if (!isSelected && existingIcon) {
        existingIcon.remove();
      }
    }
  }

  panel.onkeydown = (event) => {
    if (isComposingKeyEvent(event)) return;
    const inSearchInput =
      event.target instanceof
      (doc.defaultView?.HTMLInputElement ?? HTMLInputElement);
    if (
      event.key === "Escape" ||
      (event.key === "ArrowLeft" && !inSearchInput)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (currentId) {
        const previous = currentId;
        currentId = undefined;
        showPane(previous);
      } else overlay.close("escape");
      return;
    }
    const choices = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        currentId ? '[role="option"]' : "button:not(:disabled)",
      ),
    );
    if (!choices.length) return;
    const index = choices.indexOf(
      getActiveElementInScope(panel) as HTMLButtonElement,
    );
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        event.key === "ArrowDown"
          ? index + 1
          : (index < 0 ? choices.length : index) - 1;
      choices[(next + choices.length) % choices.length]?.focus();
    } else if (!inSearchInput && event.key === "Home") {
      event.preventDefault();
      choices[0]?.focus();
    } else if (!inSearchInput && event.key === "End") {
      event.preventDefault();
      choices[choices.length - 1]?.focus();
    } else if (event.key === "Enter" && inSearchInput) {
      event.preventDefault();
      choices[0]?.focus();
    }
  };
  return {
    element,
    close: () => overlay.close(),
    update(next: readonly ModelPickerField[], pending: boolean) {
      const sorted = [...next].sort(
        (a, b) => Number(b.isModel) - Number(a.isModel),
      );
      const sameCatalog = samePickerCatalog(fields, sorted);
      if (!sameCatalog) catalog.clear();
      const sameValues =
        sameCatalog &&
        fields.every((field, idx) => field.value === sorted[idx]!.value);
      const sameBusy = busy === pending;
      fields = sorted;
      busy = pending;
      const allReadOnly =
        fields.length > 0 &&
        fields.every((field) => Boolean(field.config.readOnly));
      element.hidden = !fields.length;
      if (element.hidden || allReadOnly) overlay.close();
      trigger.disabled = allReadOnly;
      if (allReadOnly) trigger.dataset["readonly"] = "true";
      else delete trigger.dataset["readonly"];
      chevron.toggleAttribute("hidden", allReadOnly);
      chevron.style.display = allReadOnly ? "none" : "";
      if (!sameValues) {
        name.textContent = fields
          .filter((field) => field.isModel)
          .map(selection)
          .join(" · ");
        effort.textContent = fields
          .filter((field) => !field.isModel)
          .map(selection)
          .join(" · ");
      }
      const summaryLabel = [name.textContent, effort.textContent]
        .filter(Boolean)
        .join(" · ");
      trigger.title = allReadOnly
        ? summaryLabel
        : [title, summaryLabel].filter(Boolean).join(" — ");
      trigger.setAttribute("aria-label", trigger.title);
      if (
        loading &&
        !sameCatalog &&
        fields.some(
          (field) =>
            field.isModel &&
            (field.config.options ?? []).some((opt) => opt.id !== ""),
        )
      ) {
        loading = false;
      }
      panel.setAttribute("aria-busy", String(busy || loading));
      if (overlay.isOpen) {
        if (!sameCatalog) {
          const active = getActiveElementInScope(panel) as HTMLElement | null;
          showPane(active?.dataset["value"] ?? active?.dataset["field"]);
        } else if (!sameValues || !sameBusy) {
          syncOpenPaneInPlace();
        }
      }
    },
    destroy: () => overlay.destroy(),
  };
}
