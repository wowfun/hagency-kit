import {
  DisposeBag,
  getActiveElementInScope,
  getOwnerDocument,
  setCssVar,
  type Destroyable,
} from "@pretty-aui/core/dom";
import type { TurnRailItem } from "@pretty-aui/session/process-groups";

export interface MountTurnNavigatorOptions {
  readonly container: HTMLElement;
  readonly viewport: HTMLElement;
  readonly turnLabel?: (index: number) => string;
  readonly ariaLabel?: string;
  readonly pendingActionLabel?: string;
}

export interface MountedTurnNavigator extends Destroyable {
  readonly element: HTMLElement;
  update(items: readonly TurnRailItem[], activeTurnId?: string | null): void;
}

interface MountedRailTick {
  readonly btn: HTMLButtonElement;
  turnId: string;
  item: TurnRailItem;
  previewText: string;
}

export function mountTurnNavigator(
  options: MountTurnNavigatorOptions,
): MountedTurnNavigator {
  const doc = getOwnerDocument(options.container);
  const bag = new DisposeBag();

  const nav = doc.createElement("nav");
  nav.className = "aui-turn-rail";
  nav.setAttribute("aria-label", options.ariaLabel ?? "Conversation turns");
  nav.hidden = true;

  const track = doc.createElement("div");
  track.className = "aui-turn-rail__track";

  const previewEl = doc.createElement("span");
  previewEl.className = "aui-turn-rail__preview";
  previewEl.hidden = true;

  nav.append(track, previewEl);
  options.container.appendChild(nav);

  let currentItems: readonly TurnRailItem[] = [];
  let orderedIds: string[] = [];
  let hoveredKey: string | null = null;
  let previewOwnerKey: string | null = null;
  let visibleTurnId: string | null = null;
  let fallbackActiveId: string | null = null;
  let activeTurnKey: string | null = null;
  let tabStopTurnKey: string | null = null;
  let cachedTurnEls: HTMLElement[] = [];
  const tickByKey = new Map<string, MountedRailTick>();

  const syncPreviewPosition = (entry: MountedRailTick) => {
    const navHeight = nav.clientHeight;
    if (navHeight > 0) {
      const rawCenter =
        entry.btn.offsetTop - track.scrollTop + entry.btn.offsetHeight / 2;
      const clampedY = Math.max(16, Math.min(navHeight - 16, rawCenter));
      setCssVar(previewEl, "--aui-turn-preview-y", `${Math.round(clampedY)}px`);
    } else {
      setCssVar(previewEl, "--aui-turn-preview-y", "50%");
    }
  };

  const showPreview = (entry: MountedRailTick) => {
    previewOwnerKey = entry.turnId;
    if (previewEl.textContent !== entry.previewText) {
      previewEl.textContent = entry.previewText;
    }
    syncPreviewPosition(entry);
    if (previewEl.hidden) previewEl.hidden = false;
  };

  const hidePreviewIfOwned = (turnId: string) => {
    if (previewOwnerKey !== turnId) return;
    const active = getActiveElementInScope(track);
    for (const tick of tickByKey.values()) {
      if (tick.btn === active && tick.turnId !== turnId) {
        showPreview(tick);
        return;
      }
    }
    if (hoveredKey && hoveredKey !== turnId) {
      const hoveredTick = tickByKey.get(hoveredKey);
      if (hoveredTick) {
        showPreview(hoveredTick);
        return;
      }
    }
    previewOwnerKey = null;
    if (!previewEl.hidden) previewEl.hidden = true;
  };

  const setTabStop = (nextKey: string | null) => {
    if (nextKey === tabStopTurnKey) return;
    if (tabStopTurnKey !== null) {
      const prev = tickByKey.get(tabStopTurnKey);
      if (prev && prev.btn.tabIndex !== -1) prev.btn.tabIndex = -1;
    }
    tabStopTurnKey = nextKey;
    if (nextKey !== null) {
      const next = tickByKey.get(nextKey);
      if (next && next.btn.tabIndex !== 0) next.btn.tabIndex = 0;
    }
  };

  const setActiveTurnKey = (nextKey: string | null, scrollTick = false) => {
    const resolved =
      nextKey !== null && tickByKey.has(nextKey) ? nextKey : null;
    if (resolved === activeTurnKey) return;
    if (activeTurnKey !== null) {
      const prev = tickByKey.get(activeTurnKey);
      if (prev && prev.btn.dataset["active"] !== "false") {
        prev.btn.dataset["active"] = "false";
      }
    }
    activeTurnKey = resolved;
    if (resolved !== null) {
      const next = tickByKey.get(resolved);
      if (next) {
        if (next.btn.dataset["active"] !== "true") {
          next.btn.dataset["active"] = "true";
        }
        if (scrollTick) {
          next.btn.scrollIntoView?.({ block: "nearest" });
        }
      }
    }
  };

  const ensureTurnElements = (): readonly HTMLElement[] => {
    if (
      cachedTurnEls.length > 0 &&
      cachedTurnEls[0]!.isConnected &&
      cachedTurnEls[cachedTurnEls.length - 1]!.isConnected
    ) {
      return cachedTurnEls;
    }
    cachedTurnEls = Array.from(
      options.viewport.querySelectorAll<HTMLElement>("[data-turn-id]"),
    );
    return cachedTurnEls;
  };

  const updateVisibleTurnFromScroll = () => {
    if (currentItems.length === 0) return;
    const turnEls = ensureTurnElements();
    if (turnEls.length === 0) return;
    const viewRect = options.viewport.getBoundingClientRect();
    const probeY = viewRect.top + Math.min(120, viewRect.height * 0.35);

    let lo = 0;
    let hi = turnEls.length - 1;
    let matchIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = turnEls[mid]!.getBoundingClientRect();
      if (rect.top <= probeY) {
        matchIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const chosen = turnEls[matchIdx >= 0 ? matchIdx : 0];
    const bestId = chosen?.dataset["turnId"] ?? null;
    if (bestId !== visibleTurnId) {
      visibleTurnId = bestId;
      setActiveTurnKey(visibleTurnId ?? fallbackActiveId, true);
    }
  };

  const win = doc.defaultView;
  let frame: number | undefined;
  const scheduleScrollSpy = () => {
    if (nav.hidden || frame !== undefined) return;
    if (!win?.requestAnimationFrame) return updateVisibleTurnFromScroll();
    frame = win.requestAnimationFrame(() => {
      frame = undefined;
      updateVisibleTurnFromScroll();
    });
  };
  bag.add(() => {
    if (frame !== undefined) win?.cancelAnimationFrame(frame);
  });
  bag.listen(options.viewport, "scroll", scheduleScrollSpy, {
    passive: true,
  });
  bag.listen(
    track,
    "scroll",
    () => {
      if (previewOwnerKey !== null && !previewEl.hidden) {
        const owner = tickByKey.get(previewOwnerKey);
        if (owner) syncPreviewPosition(owner);
      }
    },
    { passive: true },
  );

  bag.listen(nav, "keydown", (event: KeyboardEvent) => {
    if (orderedIds.length === 0) return;
    const targetBtn = event.target as HTMLButtonElement | null;
    const index = orderedIds.findIndex(
      (id) => tickByKey.get(id)?.btn === targetBtn,
    );
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "ArrowDown":
        next = Math.min(orderedIds.length - 1, index + 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = orderedIds.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextEntry = tickByKey.get(orderedIds[next]!);
    if (nextEntry) {
      setTabStop(nextEntry.turnId);
      nextEntry.btn.scrollIntoView?.({ block: "nearest" });
      nextEntry.btn.focus();
    }
  });

  const scrollToTurn = (item: TurnRailItem) => {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(item.turnId)
        : item.turnId.replace(/"/g, '\\"');
    const target = options.viewport.querySelector<HTMLElement>(
      `[data-turn-id="${escaped}"]`,
    );
    if (target) {
      const reducedMotion = win?.matchMedia?.(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      target.scrollIntoView({
        behavior: reducedMotion ? "instant" : "smooth",
        block: "start",
      });
    }
  };

  const update = (
    items: readonly TurnRailItem[],
    activeTurnId?: string | null,
  ) => {
    currentItems = items;
    fallbackActiveId = activeTurnId ?? null;

    if (items.length <= 1) {
      if (!nav.hidden) nav.hidden = true;
      if (tickByKey.size > 0) {
        track.replaceChildren();
        tickByKey.clear();
      }
      if (!previewEl.hidden) previewEl.hidden = true;
      orderedIds = [];
      cachedTurnEls = [];
      activeTurnKey = null;
      tabStopTurnKey = null;
      hoveredKey = null;
      previewOwnerKey = null;
      return;
    }

    const wasHidden = Boolean(nav.hidden);
    if (wasHidden) nav.hidden = false;

    const orderChanged =
      items.length !== orderedIds.length ||
      items.some((item, idx) => item.turnId !== orderedIds[idx]);
    if (orderChanged) {
      cachedTurnEls = [];
    }

    const seen = orderChanged ? new Set<string>() : null;
    const desiredButtons: HTMLButtonElement[] | null = orderChanged ? [] : null;
    const pendingSuffix = options.pendingActionLabel ?? "Action required";

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx]!;
      seen?.add(item.turnId);
      let entry = tickByKey.get(item.turnId);
      if (!entry) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "aui-turn-rail__tick";
        btn.tabIndex = -1;
        btn.dataset["active"] = "false";
        btn.dataset["turnId"] = item.turnId;
        const bar = doc.createElement("span");
        bar.className = "aui-turn-rail__bar";
        btn.appendChild(bar);

        const created: MountedRailTick = {
          btn,
          turnId: item.turnId,
          item,
          previewText: "",
        };

        btn.addEventListener("click", () => scrollToTurn(created.item));
        btn.addEventListener("pointerenter", () => {
          hoveredKey = created.turnId;
          showPreview(created);
        });
        btn.addEventListener("pointerleave", () => {
          if (hoveredKey === created.turnId) hoveredKey = null;
          if (getActiveElementInScope(track) !== btn) {
            hidePreviewIfOwned(created.turnId);
          }
        });
        btn.addEventListener("focus", () => {
          setTabStop(created.turnId);
          btn.scrollIntoView?.({ block: "nearest" });
          showPreview(created);
        });
        btn.addEventListener("blur", () => {
          if (hoveredKey !== created.turnId) {
            hidePreviewIfOwned(created.turnId);
          }
        });

        entry = created;
        tickByKey.set(item.turnId, entry);
      }

      entry.turnId = item.turnId;
      entry.item = item;
      desiredButtons?.push(entry.btn);

      const turnLabel =
        options.turnLabel?.(item.turnIndex) ?? `Turn ${item.turnIndex}`;
      const baseAria = item.label ? `${turnLabel}: ${item.label}` : turnLabel;
      const ariaLabel = item.hasPendingInteraction
        ? `${baseAria} (${pendingSuffix})`
        : baseAria;
      if (entry.btn.ariaLabel !== ariaLabel) entry.btn.ariaLabel = ariaLabel;

      const status = item.hasPendingInteraction
        ? "requires_action"
        : item.hasFailure
          ? "failed"
          : item.isStreaming
            ? "running"
            : "completed";
      if (entry.btn.dataset["status"] !== status) {
        entry.btn.dataset["status"] = status;
      }

      const previewBase = item.preview
        ? `${item.turnIndex}. ${item.label} — ${item.preview}`
        : item.label
          ? `${item.turnIndex}. ${item.label}`
          : turnLabel;
      const nextPreviewText = item.hasPendingInteraction
        ? `${previewBase} (${pendingSuffix})`
        : previewBase;
      if (entry.previewText !== nextPreviewText) {
        entry.previewText = nextPreviewText;
        if (previewOwnerKey === entry.turnId && !previewEl.hidden) {
          previewEl.textContent = nextPreviewText;
        }
      }
    }

    if (orderChanged && seen && desiredButtons) {
      for (const [k, entry] of [...tickByKey]) {
        if (!seen.has(k)) {
          if (hoveredKey === k) hoveredKey = null;
          if (previewOwnerKey === k) {
            previewOwnerKey = null;
            previewEl.hidden = true;
          }
          if (activeTurnKey === k) activeTurnKey = null;
          if (tabStopTurnKey === k) tabStopTurnKey = null;
          entry.btn.remove();
          tickByKey.delete(k);
        }
      }
      for (let idx = 0; idx < desiredButtons.length; idx += 1) {
        const target = desiredButtons[idx]!;
        const current = track.children.item(idx);
        if (current !== target) {
          track.insertBefore(target, current);
        }
      }
      while (track.children.length > desiredButtons.length) {
        track.lastElementChild?.remove();
      }
      orderedIds = items.map((it) => it.turnId);
    }

    let focusedKey: string | null = null;
    const active = getActiveElementInScope(track);
    if (track.contains(active)) {
      for (const entry of tickByKey.values()) {
        if (entry.btn === active) {
          focusedKey = entry.turnId;
          break;
        }
      }
    }
    const nextTabStopKey =
      focusedKey ??
      (tabStopTurnKey !== null && tickByKey.has(tabStopTurnKey)
        ? tabStopTurnKey
        : items[0]!.turnId);
    setTabStop(nextTabStopKey);

    const desiredActiveKey =
      visibleTurnId !== null && tickByKey.has(visibleTurnId)
        ? visibleTurnId
        : fallbackActiveId !== null && tickByKey.has(fallbackActiveId)
          ? fallbackActiveId
          : null;
    setActiveTurnKey(desiredActiveKey, orderChanged || wasHidden);

    if (orderChanged || wasHidden) {
      scheduleScrollSpy();
    }
  };

  return {
    element: nav,
    update,
    destroy: () => {
      bag.destroy();
      nav.remove();
      tickByKey.clear();
    },
  };
}
