import {
  DisposeBag,
  getActiveElementInScope,
  getOwnerDocument,
  getOwnerWindow,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";

export const WORKBENCH_NARROW_BREAKPOINT_PX = 768;
export const WORKBENCH_SIDEBAR_AUTOCOLLAPSE_PX = 1024;
export const WORKBENCH_SIDEBAR_MIN_PX = 264;
export const WORKBENCH_SIDEBAR_MAX_PX = 420;
export const WORKBENCH_SIDEBAR_DEFAULT_PX = 280;
export const WORKBENCH_PRIMARY_MIN_PX = 380;
export const WORKBENCH_COMPANION_MIN_PX = 320;
export const WORKBENCH_COMPANION_DEFAULT_RATIO = 0.44;
export const WORKBENCH_RESIZE_STEP_PX = 16;

export interface WorkbenchShellLabels {
  readonly sidebarAria?: string;
  readonly primaryAria?: string;
  readonly companionAria?: string;
  readonly resizeSidebar?: string;
  readonly resizeCompanion?: string;
}

export type WorkbenchCompanionMode =
  "closed" | "split" | "fullscreen" | "takeover";

export interface WorkbenchLayoutSnapshot {
  readonly widthPx: number;
  readonly isNarrow: boolean;
  readonly sidebarOpen: boolean;
  readonly companionOpen: boolean;
  readonly companionMode: WorkbenchCompanionMode;
  readonly companionFullscreen: boolean;
  readonly desiredCompanionOpen: boolean;
  readonly sidebarWidthPx: number;
  readonly companionWidthPx: number;
  readonly companionRatio: number;
}

export interface MountWorkbenchShellOptions {
  readonly container: HTMLElement;
  readonly doc?: Document;
  readonly initialSidebarWidthPx?: number;
  readonly initialSidebarOpen?: boolean;
  readonly initialCompanionOpen?: boolean;
  readonly initialCompanionRatio?: number;
  readonly initialWidthPx?: number;
  readonly labels?: WorkbenchShellLabels;
  readonly onLayoutChange?: (snapshot: WorkbenchLayoutSnapshot) => void;
}

export interface MountedWorkbenchShell extends Destroyable {
  readonly root: HTMLElement;
  readonly sidebarEl: HTMLElement;
  readonly sidebarTopHost: HTMLElement;
  readonly sidebarBodyHost: HTMLElement;
  readonly sidebarFooterHost: HTMLElement;
  readonly sidebarResizer: HTMLElement;
  readonly stageEl: HTMLElement;
  readonly primaryHost: HTMLElement;
  readonly companionResizer: HTMLElement;
  readonly companionHost: HTMLElement;
  getLayout(): WorkbenchLayoutSnapshot;
  setSidebarOpen(open: boolean): void;
  toggleSidebar(): boolean;
  setCompanionOpen(open: boolean): void;
  toggleCompanion(): boolean;
  setCompanionFullscreen(fullscreen: boolean): void;
  toggleCompanionFullscreen(): boolean;
  measureLayout(overrideWidthPx?: number | null): WorkbenchLayoutSnapshot;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function mountWorkbenchShell(
  options: MountWorkbenchShellOptions,
): MountedWorkbenchShell {
  const doc = options.doc ?? getOwnerDocument(options.container);
  const win = getOwnerWindow(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;

  const root = doc.createElement("div");
  root.className = "aui-root aui-workbench";

  const sidebarEl = doc.createElement("aside");
  sidebarEl.className = "aui-workbench__sidebar";
  sidebarEl.setAttribute("aria-label", labels?.sidebarAria ?? "Sessions");

  const sidebarTopHost = doc.createElement("div");
  sidebarTopHost.className = "aui-workbench__sidebar-top";
  const sidebarBodyHost = doc.createElement("div");
  sidebarBodyHost.className = "aui-workbench__sidebar-body";
  const sidebarFooterHost = doc.createElement("div");
  sidebarFooterHost.className = "aui-workbench__sidebar-footer";
  sidebarEl.append(sidebarTopHost, sidebarBodyHost, sidebarFooterHost);

  const sidebarResizer = doc.createElement("div");
  sidebarResizer.className = "aui-workbench__resizer";
  sidebarResizer.dataset["resizer"] = "sidebar";
  sidebarResizer.setAttribute("role", "separator");
  sidebarResizer.setAttribute("aria-orientation", "vertical");
  sidebarResizer.setAttribute(
    "aria-label",
    labels?.resizeSidebar ?? "Resize sidebar",
  );
  sidebarResizer.tabIndex = 0;

  const stageEl = doc.createElement("div");
  stageEl.className = "aui-workbench__stage";

  const primaryHost = doc.createElement("main");
  primaryHost.className = "aui-workbench__primary";
  if (labels?.primaryAria) {
    primaryHost.setAttribute("aria-label", labels.primaryAria);
  }

  const companionResizer = doc.createElement("div");
  companionResizer.className = "aui-workbench__resizer";
  companionResizer.dataset["resizer"] = "companion";
  companionResizer.setAttribute("role", "separator");
  companionResizer.setAttribute("aria-orientation", "vertical");
  companionResizer.setAttribute(
    "aria-label",
    labels?.resizeCompanion ?? "Resize Extra Side Chat",
  );
  companionResizer.tabIndex = 0;

  const companionHost = doc.createElement("section");
  companionHost.className = "aui-workbench__companion";
  companionHost.setAttribute(
    "aria-label",
    labels?.companionAria ?? "Extra Side Chat",
  );

  const instanceSuffix = Math.random().toString(36).slice(2, 8);
  if (!sidebarEl.id) sidebarEl.id = `aui-wb-sidebar-${instanceSuffix}`;
  if (!companionHost.id)
    companionHost.id = `aui-wb-companion-${instanceSuffix}`;
  sidebarResizer.setAttribute("aria-controls", sidebarEl.id);
  companionResizer.setAttribute("aria-controls", companionHost.id);

  stageEl.append(primaryHost, companionResizer, companionHost);
  root.append(sidebarEl, sidebarResizer, stageEl);
  options.container.appendChild(root);

  let sidebarWidthPx = clamp(
    options.initialSidebarWidthPx ?? WORKBENCH_SIDEBAR_DEFAULT_PX,
    WORKBENCH_SIDEBAR_MIN_PX,
    WORKBENCH_SIDEBAR_MAX_PX,
  );
  let userSidebarOverride: boolean | null =
    options.initialSidebarOpen !== undefined
      ? options.initialSidebarOpen
      : null;
  let desiredCompanionOpen = Boolean(options.initialCompanionOpen);
  let desiredCompanionFullscreen = false;
  let narrowCompanionTakeover = false;
  let companionRatio = clamp(
    options.initialCompanionRatio ?? WORKBENCH_COMPANION_DEFAULT_RATIO,
    0.2,
    0.7,
  );
  let explicitWidthOverride: number | undefined = options.initialWidthPx;
  let lastSnapshot: WorkbenchLayoutSnapshot | null = null;

  const readCurrentWidth = (): number => {
    if (
      explicitWidthOverride !== undefined &&
      Number.isFinite(explicitWidthOverride) &&
      explicitWidthOverride > 0
    ) {
      return explicitWidthOverride;
    }
    const rectWidth = root.getBoundingClientRect().width;
    if (Number.isFinite(rectWidth) && rectWidth > 0) {
      return Math.round(rectWidth);
    }
    const clientWidth = options.container.clientWidth || win.innerWidth;
    if (Number.isFinite(clientWidth) && clientWidth > 0) {
      return Math.round(clientWidth);
    }
    return 1280;
  };

  const applyLayout = (
    overrideWidthPx?: number | null,
  ): WorkbenchLayoutSnapshot => {
    if (overrideWidthPx === null) {
      explicitWidthOverride = undefined;
    } else if (overrideWidthPx !== undefined) {
      explicitWidthOverride = overrideWidthPx;
    }
    const widthPx = readCurrentWidth();
    const isNarrow = widthPx < WORKBENCH_NARROW_BREAKPOINT_PX;

    let effectiveSidebarOpen = false;
    let effectiveCompanionOpen = false;
    let companionMode: WorkbenchCompanionMode = "closed";
    let effectivePrimaryHidden = false;
    let appliedSidebarPx = sidebarWidthPx;
    let appliedCompanionPx = WORKBENCH_COMPANION_MIN_PX;

    if (!isNarrow) {
      narrowCompanionTakeover = false;
      const autoSidebar = widthPx >= WORKBENCH_SIDEBAR_AUTOCOLLAPSE_PX;
      effectiveSidebarOpen =
        userSidebarOverride !== null ? userSidebarOverride : autoSidebar;

      const maxSidebarForViewport = Math.min(
        WORKBENCH_SIDEBAR_MAX_PX,
        Math.max(WORKBENCH_SIDEBAR_MIN_PX, widthPx - WORKBENCH_PRIMARY_MIN_PX),
      );
      appliedSidebarPx = clamp(
        sidebarWidthPx,
        WORKBENCH_SIDEBAR_MIN_PX,
        maxSidebarForViewport,
      );

      if (
        effectiveSidebarOpen &&
        widthPx < WORKBENCH_SIDEBAR_MIN_PX + WORKBENCH_PRIMARY_MIN_PX
      ) {
        effectiveSidebarOpen = false;
      }

      const minDualStagePx =
        WORKBENCH_PRIMARY_MIN_PX + WORKBENCH_COMPANION_MIN_PX;
      if (desiredCompanionOpen) {
        if (desiredCompanionFullscreen) {
          effectiveSidebarOpen = false;
          effectivePrimaryHidden = true;
          effectiveCompanionOpen = true;
          companionMode = "fullscreen";
          appliedCompanionPx = widthPx;
        } else {
          if (
            effectiveSidebarOpen &&
            widthPx - appliedSidebarPx < minDualStagePx &&
            widthPx >= minDualStagePx
          ) {
            // Give room to the requested companion split on medium viewports (e.g. 768..963px)
            effectiveSidebarOpen = false;
          }
          const stageWidth = effectiveSidebarOpen
            ? widthPx - appliedSidebarPx
            : widthPx;
          if (stageWidth >= minDualStagePx) {
            effectiveCompanionOpen = true;
            companionMode = "split";
            const maxCompanionPx = Math.max(
              WORKBENCH_COMPANION_MIN_PX,
              stageWidth - WORKBENCH_PRIMARY_MIN_PX,
            );
            appliedCompanionPx = clamp(
              Math.round(stageWidth * companionRatio),
              WORKBENCH_COMPANION_MIN_PX,
              maxCompanionPx,
            );
          }
        }
      }
    } else if (narrowCompanionTakeover && desiredCompanionOpen) {
      effectiveCompanionOpen = true;
      companionMode = "takeover";
      effectivePrimaryHidden = true;
      appliedCompanionPx = widthPx;
    }

    const nextLayoutMode = isNarrow ? "narrow" : "wide";
    if (root.dataset["layoutMode"] !== nextLayoutMode) {
      root.dataset["layoutMode"] = nextLayoutMode;
    }
    const nextSidebarAttr = String(effectiveSidebarOpen);
    if (root.dataset["sidebarOpen"] !== nextSidebarAttr) {
      root.dataset["sidebarOpen"] = nextSidebarAttr;
    }
    const nextCompanionAttr = String(effectiveCompanionOpen);
    if (root.dataset["companionOpen"] !== nextCompanionAttr) {
      root.dataset["companionOpen"] = nextCompanionAttr;
    }
    if (root.dataset["companionMode"] !== companionMode) {
      root.dataset["companionMode"] = companionMode;
    }
    if (!lastSnapshot || lastSnapshot.sidebarWidthPx !== appliedSidebarPx) {
      root.style.setProperty(
        "--aui-workbench-sidebar-width",
        `${appliedSidebarPx}px`,
      );
    }
    if (!lastSnapshot || lastSnapshot.companionWidthPx !== appliedCompanionPx) {
      root.style.setProperty(
        "--aui-workbench-companion-width",
        `${appliedCompanionPx}px`,
      );
    }

    const focusFirstVisibleIn = (host: HTMLElement): boolean => {
      if (host.hidden) return false;
      const candidates = host.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([hidden]), a[href]:not([hidden]), input:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])',
      );
      for (const el of candidates) {
        if (el.closest("[hidden]") !== null) continue;
        el.focus({ preventScroll: true });
        return true;
      }
      return false;
    };

    const activeEl = getActiveElementInScope(sidebarEl);
    const focusWasInSidebar =
      !sidebarEl.hidden &&
      !effectiveSidebarOpen &&
      activeEl !== null &&
      sidebarEl.contains(activeEl);
    const focusWasInPrimary =
      !primaryHost.hidden &&
      effectivePrimaryHidden &&
      activeEl !== null &&
      primaryHost.contains(activeEl);
    const focusWasInCompanion =
      !companionHost.hidden &&
      !effectiveCompanionOpen &&
      activeEl !== null &&
      companionHost.contains(activeEl);

    // Park hidden columns via `hidden` without unmounting or detaching slot children.
    if (sidebarEl.hidden !== !effectiveSidebarOpen) {
      sidebarEl.hidden = !effectiveSidebarOpen;
    }
    if (sidebarResizer.hidden !== !effectiveSidebarOpen) {
      sidebarResizer.hidden = !effectiveSidebarOpen;
    }
    if (primaryHost.hidden !== effectivePrimaryHidden) {
      primaryHost.hidden = effectivePrimaryHidden;
    }
    if (companionResizer.hidden !== (companionMode !== "split")) {
      companionResizer.hidden = companionMode !== "split";
    }
    if (companionHost.hidden !== !effectiveCompanionOpen) {
      companionHost.hidden = !effectiveCompanionOpen;
    }

    if (focusWasInPrimary) {
      focusFirstVisibleIn(companionHost);
    } else if (focusWasInCompanion) {
      focusFirstVisibleIn(primaryHost) || focusFirstVisibleIn(sidebarEl);
    } else if (focusWasInSidebar) {
      focusFirstVisibleIn(primaryHost) || focusFirstVisibleIn(companionHost);
    }

    const setAttrIfChanged = (el: HTMLElement, attr: string, val: string) => {
      if (el.getAttribute(attr) !== val) el.setAttribute(attr, val);
    };

    const sidebarMaxNow = Math.min(
      WORKBENCH_SIDEBAR_MAX_PX,
      Math.max(
        WORKBENCH_SIDEBAR_MIN_PX,
        widthPx -
          WORKBENCH_PRIMARY_MIN_PX -
          (effectiveCompanionOpen ? WORKBENCH_COMPANION_MIN_PX : 0),
      ),
    );
    setAttrIfChanged(
      sidebarResizer,
      "aria-valuemin",
      String(WORKBENCH_SIDEBAR_MIN_PX),
    );
    setAttrIfChanged(sidebarResizer, "aria-valuemax", String(sidebarMaxNow));
    setAttrIfChanged(sidebarResizer, "aria-valuenow", String(appliedSidebarPx));

    const stageWidthNow = effectiveSidebarOpen
      ? Math.max(0, widthPx - appliedSidebarPx)
      : widthPx;
    const companionMaxNow = Math.max(
      WORKBENCH_COMPANION_MIN_PX,
      stageWidthNow - WORKBENCH_PRIMARY_MIN_PX,
    );
    setAttrIfChanged(
      companionResizer,
      "aria-valuemin",
      String(WORKBENCH_COMPANION_MIN_PX),
    );
    setAttrIfChanged(
      companionResizer,
      "aria-valuemax",
      String(companionMaxNow),
    );
    setAttrIfChanged(
      companionResizer,
      "aria-valuenow",
      String(appliedCompanionPx),
    );

    const snapshot: WorkbenchLayoutSnapshot = {
      widthPx,
      isNarrow,
      sidebarOpen: effectiveSidebarOpen,
      companionOpen: effectiveCompanionOpen,
      companionMode,
      companionFullscreen: companionMode === "fullscreen",
      desiredCompanionOpen,
      sidebarWidthPx: appliedSidebarPx,
      companionWidthPx: appliedCompanionPx,
      companionRatio,
    };

    const changed =
      !lastSnapshot ||
      lastSnapshot.isNarrow !== snapshot.isNarrow ||
      lastSnapshot.sidebarOpen !== snapshot.sidebarOpen ||
      lastSnapshot.companionOpen !== snapshot.companionOpen ||
      lastSnapshot.companionMode !== snapshot.companionMode ||
      lastSnapshot.sidebarWidthPx !== snapshot.sidebarWidthPx ||
      lastSnapshot.companionWidthPx !== snapshot.companionWidthPx;
    lastSnapshot = snapshot;
    if (changed) {
      options.onLayoutChange?.(snapshot);
    }
    return snapshot;
  };

  // Drag & keyboard resizing for Left Sidebar
  const bindResizer = (
    handle: HTMLElement,
    onDeltaX: (clientX: number, startX: number, startValue: number) => void,
    getStartValue: () => number,
    onKey: (key: string) => boolean,
  ) => {
    let activeDragCancel: (() => void) | null = null;
    bag.add(() => activeDragCancel?.());
    bag.listen(handle, "pointerdown", (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      activeDragCancel?.();
      const startX = event.clientX;
      const startVal = getStartValue();
      handle.dataset["dragging"] = "true";
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in JSDOM may lack an active pointerId
      }
      let pendingClientX: number | null = null;
      let moveRafId: number | null = null;
      const cancelMoveRaf = () => {
        if (moveRafId !== null) {
          win.cancelAnimationFrame(moveRafId);
          moveRafId = null;
        }
      };
      const flushMove = () => {
        moveRafId = null;
        if (pendingClientX !== null && !bag.isDestroyed) {
          const x = pendingClientX;
          pendingClientX = null;
          onDeltaX(x, startX, startVal);
        }
      };
      const onMove = (moveEvent: PointerEvent) => {
        pendingClientX = moveEvent.clientX;
        if (moveRafId === null) {
          moveRafId = win.requestAnimationFrame(flushMove);
        }
      };
      const cleanupDrag = () => {
        cancelMoveRaf();
        if (activeDragCancel === cleanupDrag) activeDragCancel = null;
        delete handle.dataset["dragging"];
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onEnd);
        handle.removeEventListener("pointercancel", onEnd);
        handle.removeEventListener("lostpointercapture", onEnd);
      };
      const onEnd = () => {
        cancelMoveRaf();
        flushMove();
        cleanupDrag();
      };
      activeDragCancel = cleanupDrag;
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onEnd);
      handle.addEventListener("pointercancel", onEnd);
      handle.addEventListener("lostpointercapture", onEnd);
    });

    bag.listen(handle, "keydown", (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      if (onKey(event.key)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
  };

  bindResizer(
    sidebarResizer,
    (clientX, startX, startVal) => {
      const snap = lastSnapshot ?? applyLayout();
      const maxAllowed = Math.min(
        WORKBENCH_SIDEBAR_MAX_PX,
        Math.max(
          WORKBENCH_SIDEBAR_MIN_PX,
          snap.widthPx -
            WORKBENCH_PRIMARY_MIN_PX -
            (snap.companionOpen ? WORKBENCH_COMPANION_MIN_PX : 0),
        ),
      );
      sidebarWidthPx = clamp(
        Math.round(startVal + (clientX - startX)),
        WORKBENCH_SIDEBAR_MIN_PX,
        maxAllowed,
      );
      applyLayout();
    },
    () => (lastSnapshot ?? applyLayout()).sidebarWidthPx,
    (key) => {
      const snap = lastSnapshot ?? applyLayout();
      const maxAllowed = Math.min(
        WORKBENCH_SIDEBAR_MAX_PX,
        Math.max(
          WORKBENCH_SIDEBAR_MIN_PX,
          snap.widthPx -
            WORKBENCH_PRIMARY_MIN_PX -
            (snap.companionOpen ? WORKBENCH_COMPANION_MIN_PX : 0),
        ),
      );
      if (key === "ArrowLeft") {
        sidebarWidthPx = clamp(
          snap.sidebarWidthPx - WORKBENCH_RESIZE_STEP_PX,
          WORKBENCH_SIDEBAR_MIN_PX,
          maxAllowed,
        );
        applyLayout();
        return true;
      }
      if (key === "ArrowRight") {
        sidebarWidthPx = clamp(
          snap.sidebarWidthPx + WORKBENCH_RESIZE_STEP_PX,
          WORKBENCH_SIDEBAR_MIN_PX,
          maxAllowed,
        );
        applyLayout();
        return true;
      }
      if (key === "Home") {
        sidebarWidthPx = WORKBENCH_SIDEBAR_MIN_PX;
        applyLayout();
        return true;
      }
      if (key === "End") {
        sidebarWidthPx = maxAllowed;
        applyLayout();
        return true;
      }
      return false;
    },
  );

  bindResizer(
    companionResizer,
    (clientX, startX, startVal) => {
      const snap = lastSnapshot ?? applyLayout();
      const stageWidth = snap.sidebarOpen
        ? snap.widthPx - snap.sidebarWidthPx
        : snap.widthPx;
      if (stageWidth <= 0) return;
      const maxCompanion = Math.max(
        WORKBENCH_COMPANION_MIN_PX,
        stageWidth - WORKBENCH_PRIMARY_MIN_PX,
      );
      // Dragging left widens companion; dragging right narrows companion.
      const nextCompanionPx = clamp(
        Math.round(startVal - (clientX - startX)),
        WORKBENCH_COMPANION_MIN_PX,
        maxCompanion,
      );
      companionRatio = clamp(nextCompanionPx / stageWidth, 0.2, 0.7);
      applyLayout();
    },
    () => (lastSnapshot ?? applyLayout()).companionWidthPx,
    (key) => {
      const snap = lastSnapshot ?? applyLayout();
      const stageWidth = snap.sidebarOpen
        ? snap.widthPx - snap.sidebarWidthPx
        : snap.widthPx;
      if (stageWidth <= 0) return false;
      const maxCompanion = Math.max(
        WORKBENCH_COMPANION_MIN_PX,
        stageWidth - WORKBENCH_PRIMARY_MIN_PX,
      );
      let nextPx: number | null = null;
      if (key === "ArrowLeft") {
        nextPx = clamp(
          snap.companionWidthPx + WORKBENCH_RESIZE_STEP_PX,
          WORKBENCH_COMPANION_MIN_PX,
          maxCompanion,
        );
      } else if (key === "ArrowRight") {
        nextPx = clamp(
          snap.companionWidthPx - WORKBENCH_RESIZE_STEP_PX,
          WORKBENCH_COMPANION_MIN_PX,
          maxCompanion,
        );
      } else if (key === "Home") {
        nextPx = WORKBENCH_COMPANION_MIN_PX;
      } else if (key === "End") {
        nextPx = maxCompanion;
      }
      if (nextPx === null) return false;
      companionRatio = clamp(nextPx / stageWidth, 0.2, 0.7);
      applyLayout();
      return true;
    },
  );

  if (typeof win.ResizeObserver === "function") {
    const ro = new win.ResizeObserver((entries) => {
      const entry = entries[0];
      const boxWidth = entry?.contentRect?.width;
      if (boxWidth && boxWidth > 0) {
        explicitWidthOverride = undefined;
        applyLayout(Math.round(boxWidth));
      } else {
        applyLayout();
      }
    });
    ro.observe(root);
    bag.add(() => ro.disconnect());
  } else {
    bag.listen(win, "resize", () => {
      if (explicitWidthOverride === undefined) {
        applyLayout();
      }
    });
  }

  applyLayout();

  const syncNarrowTakeover = (open: boolean) => {
    const curNarrow = readCurrentWidth() < WORKBENCH_NARROW_BREAKPOINT_PX;
    narrowCompanionTakeover = open && curNarrow;
  };

  return {
    root,
    sidebarEl,
    sidebarTopHost,
    sidebarBodyHost,
    sidebarFooterHost,
    sidebarResizer,
    stageEl,
    primaryHost,
    companionResizer,
    companionHost,
    getLayout() {
      return lastSnapshot ?? applyLayout();
    },
    setSidebarOpen(open: boolean) {
      userSidebarOverride = open;
      applyLayout();
    },
    toggleSidebar() {
      const cur = (lastSnapshot ?? applyLayout()).sidebarOpen;
      userSidebarOverride = !cur;
      return applyLayout().sidebarOpen;
    },
    setCompanionOpen(open: boolean) {
      desiredCompanionOpen = open;
      if (!open) {
        desiredCompanionFullscreen = false;
      }
      syncNarrowTakeover(open);
      applyLayout();
    },
    toggleCompanion() {
      const curOpen = (lastSnapshot ?? applyLayout()).companionOpen;
      desiredCompanionOpen = !curOpen;
      if (!desiredCompanionOpen) {
        desiredCompanionFullscreen = false;
      }
      syncNarrowTakeover(desiredCompanionOpen);
      return applyLayout().companionOpen;
    },
    setCompanionFullscreen(fullscreen: boolean) {
      desiredCompanionFullscreen = fullscreen;
      if (fullscreen) {
        desiredCompanionOpen = true;
        syncNarrowTakeover(true);
      }
      applyLayout();
    },
    toggleCompanionFullscreen() {
      if (readCurrentWidth() < WORKBENCH_NARROW_BREAKPOINT_PX) {
        return false;
      }
      const next = !desiredCompanionFullscreen;
      desiredCompanionFullscreen = next;
      if (next) {
        desiredCompanionOpen = true;
      }
      return applyLayout().companionFullscreen;
    },
    measureLayout(overrideWidthPx?: number) {
      return applyLayout(overrideWidthPx);
    },
    destroy() {
      bag.destroy();
      root.remove();
    },
  };
}
