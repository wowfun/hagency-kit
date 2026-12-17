import {
  DisposeBag,
  getOwnerDocument,
  getOwnerWindow,
  isComposingKeyEvent,
  setCssVar,
  type Destroyable,
} from "@pretty-aui/core/dom";
import {
  createProcessProjectionCache,
  projectSessionTurns,
  type SessionTurnProjection,
} from "@pretty-aui/session/process-groups";
import { formatSettledOutcome } from "./interaction-outcome.js";
import type { SettledInteractionItem } from "@pretty-aui/session/interaction";
import type { SessionSnapshot } from "@pretty-aui/session/store";
import {
  filterTrajectoryRecords,
  isTrajectoryRecordExpanded,
  type TrajectoryProjection,
  type TrajectoryLabels,
  panTrajectoryBrush,
  projectSessionTrajectory,
  searchTrajectoryRecords,
  zoomTrajectoryBrush,
  type TrajectoryBrushRange,
  type TrajectoryFoldDepth,
  type TrajectoryRecord,
} from "@pretty-aui/session/trajectory";
import { createSegmentedControl } from "./segmented-control.js";
import { createStateDot } from "./state-dot.js";

export interface TrajectoryViewLabels extends Omit<
  TrajectoryLabels,
  "outcomeLabel"
> {
  readonly settledOutcome?: (record: SettledInteractionItem) => string;
  readonly trajectorySummary?: (
    turns: number,
    calls: number,
    subcalls: number,
    failed: number,
  ) => string;
  readonly searchPlaceholder?: string;
  readonly foldTurns?: string;
  readonly foldCalls?: string;
  readonly foldSubcalls?: string;
  readonly zoomIn?: string;
  readonly zoomOut?: string;
  readonly resetZoom?: string;
}

export interface MountTrajectoryViewOptions {
  readonly container: HTMLElement;
  readonly labels?: TrajectoryViewLabels;
}

export interface MountedTrajectoryView extends Destroyable {
  readonly element: HTMLElement;
  update(
    session: SessionSnapshot | null,
    turnProjection?: SessionTurnProjection,
  ): void;
}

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

function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function mountTrajectoryView(
  options: MountTrajectoryViewOptions,
): MountedTrajectoryView {
  const doc = getOwnerDocument(options.container);
  const win = getOwnerWindow(options.container);
  const bag = new DisposeBag();
  const labels = options.labels;

  const root = createElement(doc, "div", "aui-trajectory");
  const toolbar = createElement(doc, "div", "aui-trajectory__toolbar");

  const searchBox = createElement(doc, "search", "aui-trajectory__search");
  const searchInput = createElement(doc, "input", "aui-input");
  searchInput.type = "search";
  searchInput.placeholder =
    labels?.searchPlaceholder ?? "Search turns & tool calls…";
  searchInput.setAttribute(
    "aria-label",
    labels?.searchPlaceholder ?? "Search trajectory",
  );
  searchBox.appendChild(searchInput);

  let foldDepth: TrajectoryFoldDepth = "calls";
  let searchQuery = "";
  let latestSession: SessionSnapshot | null = null;
  let latestTurnProjection: SessionTurnProjection | null = null;
  let brush: TrajectoryBrushRange = { startRatio: 0, endRatio: 1 };
  let projection: TrajectoryProjection | null = null;
  let cachedSummaryText = "";
  let searchThrottleRaf: number | null = null;
  let searchTrailingPending = false;
  const turnCache = createProcessProjectionCache();
  const toggledIds = new Set<string>();

  const foldControl = createSegmentedControl<TrajectoryFoldDepth>({
    doc,
    ariaLabel: "Trajectory fold level",
    value: foldDepth,
    options: [
      { value: "turns", label: labels?.foldTurns ?? "Turns" },
      { value: "calls", label: labels?.foldCalls ?? "Calls" },
      { value: "subcalls", label: labels?.foldSubcalls ?? "Subcalls" },
    ],
    onChange: (val) => {
      foldDepth = val;
      toggledIds.clear();
      render();
    },
  });
  bag.add(foldControl);

  const summaryHost = createElement(doc, "div", "aui-trajectory__summary");
  toolbar.append(searchBox, foldControl.element, summaryHost);

  const timelineSection = createElement(doc, "div", "aui-trajectory__timeline");
  timelineSection.hidden = true;
  const timelineControls = createElement(doc, "div", "aui-trajectory__summary");
  const zoomInBtn = createElement(
    doc,
    "button",
    "aui-btn aui-btn--ghost",
    labels?.zoomIn ?? "+",
  );
  zoomInBtn.type = "button";
  zoomInBtn.setAttribute("aria-label", "Zoom in timeline");
  const zoomOutBtn = createElement(
    doc,
    "button",
    "aui-btn aui-btn--ghost",
    labels?.zoomOut ?? "−",
  );
  zoomOutBtn.type = "button";
  zoomOutBtn.setAttribute("aria-label", "Zoom out timeline");
  const resetZoomBtn = createElement(
    doc,
    "button",
    "aui-btn aui-btn--ghost",
    labels?.resetZoom ?? "Reset",
  );
  resetZoomBtn.type = "button";
  timelineControls.append(zoomInBtn, zoomOutBtn, resetZoomBtn);

  const timelineTrack = createElement(
    doc,
    "div",
    "aui-trajectory__timeline-track",
  );
  timelineTrack.tabIndex = 0;
  timelineTrack.setAttribute("role", "group");
  timelineTrack.setAttribute("aria-label", "Timeline window");
  timelineSection.append(timelineTrack, timelineControls);

  const viewport = createElement(doc, "div", "aui-trajectory__viewport");
  root.append(toolbar, timelineSection, viewport);
  options.container.replaceChildren(root);

  const cancelSearchRaf = () => {
    if (searchThrottleRaf !== null) {
      win.cancelAnimationFrame?.(searchThrottleRaf);
      searchThrottleRaf = null;
    }
    searchTrailingPending = false;
  };
  bag.add(cancelSearchRaf);

  bag.listen(searchInput, "input", () => {
    searchQuery = searchInput.value;
    if (
      searchThrottleRaf === null ||
      typeof win.requestAnimationFrame !== "function"
    ) {
      render();
      if (typeof win.requestAnimationFrame === "function") {
        searchThrottleRaf = win.requestAnimationFrame(() => {
          searchThrottleRaf = null;
          if (searchTrailingPending && !bag.isDestroyed) {
            searchTrailingPending = false;
            render();
          }
        });
      }
    } else {
      searchTrailingPending = true;
    }
  });
  bag.listen(zoomInBtn, "click", () => {
    brush = zoomTrajectoryBrush(brush, 0.6);
    render();
  });
  bag.listen(zoomOutBtn, "click", () => {
    brush = zoomTrajectoryBrush(brush, 1.6);
    render();
  });
  bag.listen(resetZoomBtn, "click", () => {
    brush = { startRatio: 0, endRatio: 1 };
    render();
  });
  bag.listen(timelineTrack, "keydown", (ev: KeyboardEvent) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || isComposingKeyEvent(ev)) {
      return;
    }
    const step = ev.shiftKey ? 0.2 : 0.08;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      brush = panTrajectoryBrush(brush, -step);
      render();
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      brush = panTrajectoryBrush(brush, step);
      render();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      brush = panTrajectoryBrush(brush, -1);
      render();
    } else if (ev.key === "End") {
      ev.preventDefault();
      brush = panTrajectoryBrush(brush, 1);
      render();
    } else if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      brush = zoomTrajectoryBrush(brush, 0.6);
      render();
    } else if (ev.key === "-") {
      ev.preventDefault();
      brush = zoomTrajectoryBrush(brush, 1.6);
      render();
    } else if (ev.key === "0") {
      ev.preventDefault();
      brush = { startRatio: 0, endRatio: 1 };
      render();
    }
  });
  bag.listen(timelineTrack, "wheel", (ev: WheelEvent) => {
    if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
      ev.preventDefault();
      brush = panTrajectoryBrush(brush, ev.deltaX > 0 ? 0.08 : -0.08);
      render();
    }
  });

  const createRow = (record: TrajectoryRecord, expandable: boolean) => {
    const element = createElement(doc, "div", "aui-trajectory__node");
    const row = createElement(
      doc,
      expandable ? "button" : "div",
      "aui-trajectory__node-row",
    );
    const dot = createStateDot({ doc });
    const title = createElement(doc, "strong");
    const subtitle = createElement(doc, "span", "aui-tool__subject");
    const duration = createElement(doc, "span", "aui-trajectory__duration");
    row.append(dot.element, title, subtitle, duration);
    element.append(row);
    if (expandable) {
      row.setAttribute("type", "button");
      const id = record.id;
      row.addEventListener("click", () => {
        if (toggledIds.has(id)) toggledIds.delete(id);
        else toggledIds.add(id);
        render();
      });
    }
    return {
      element,
      row,
      title,
      subtitle,
      duration,
      dot,
      expandable,
      lastDepth: -1,
      lastMatched: "",
      lastKind: "",
      lastExpanded: "",
    };
  };
  const rows = new Map<string, ReturnType<typeof createRow>>();
  const bars = new Map<string, HTMLElement>();
  const setText = (node: HTMLElement, text: string) => {
    if (node.textContent !== text) node.textContent = text;
  };

  const computeSummaryText = (proj: TrajectoryProjection): string => {
    let turnCount = 0;
    let callCount = 0;
    let subCallCount = 0;
    let failedCount = 0;
    for (const r of proj.records) {
      if (r.kind === "turn") turnCount += 1;
      else if (r.kind === "tool") callCount += 1;
      else if (r.kind === "subcall") subCallCount += 1;
      if (r.status === "failed" || r.status === "auto_denied") failedCount += 1;
    }
    const summaryParts = [`${turnCount} turns`, `${callCount} calls`];
    if (subCallCount > 0) summaryParts.push(`${subCallCount} subcalls`);
    if (failedCount > 0) summaryParts.push(`${failedCount} failed`);
    if (labels?.trajectorySummary) {
      summaryParts.splice(
        0,
        summaryParts.length,
        labels.trajectorySummary(
          turnCount,
          callCount,
          subCallCount,
          failedCount,
        ),
      );
    }
    if (proj.totalSpanMs !== undefined) {
      summaryParts.push(formatDurationMs(proj.totalSpanMs));
    }
    return summaryParts.join(" · ");
  };

  const render = () => {
    if (!projection) {
      rows.clear();
      bars.clear();
      timelineTrack.replaceChildren();
      summaryHost.replaceChildren();
      timelineSection.hidden = true;
      viewport.replaceChildren();
      return;
    }

    setText(summaryHost, cachedSummaryText);

    if (
      projection.hasTimeline &&
      projection.spans.length > 0 &&
      projection.domainStartMs !== undefined &&
      projection.domainEndMs !== undefined
    ) {
      timelineSection.hidden = false;
      const visibleBarIds = new Set<string>();
      const totalSpan = Math.max(
        1,
        projection.domainEndMs - projection.domainStartMs,
      );
      const rangeStartMs =
        projection.domainStartMs + brush.startRatio * totalSpan;
      const rangeEndMs = projection.domainStartMs + brush.endRatio * totalSpan;
      const rangeDuration = Math.max(1, rangeEndMs - rangeStartMs);

      const MAX_TIMELINE_LANES = 4;
      const laneEndMs: number[] = [];
      let usedLaneCount = 1;

      for (const sp of projection.spans) {
        if (sp.endMs < rangeStartMs || sp.startMs > rangeEndMs) continue;
        const clippedStart = Math.max(rangeStartMs, sp.startMs);
        const clippedEnd = Math.min(rangeEndMs, sp.endMs);
        visibleBarIds.add(sp.recordId);
        let bar = bars.get(sp.recordId);
        if (!bar) {
          bar = createElement(doc, "span", "aui-trajectory__span");
          bars.set(sp.recordId, bar);
          timelineTrack.appendChild(bar);
        }
        if (sp.status) {
          if (bar.dataset["status"] !== sp.status) {
            bar.dataset["status"] = sp.status;
          }
        } else if (bar.dataset["status"] !== undefined) {
          delete bar.dataset["status"];
        }
        let lane = Math.min(MAX_TIMELINE_LANES - 1, Math.max(0, sp.depth));
        while (
          lane < MAX_TIMELINE_LANES - 1 &&
          (laneEndMs[lane] ?? -Infinity) > clippedStart
        ) {
          lane += 1;
        }
        laneEndMs[lane] = Math.max(laneEndMs[lane] ?? -Infinity, clippedEnd);
        if (lane + 1 > usedLaneCount) usedLaneCount = lane + 1;

        const leftPct = Math.max(
          0,
          Math.min(100, ((clippedStart - rangeStartMs) / rangeDuration) * 100),
        );
        const widthPct = Math.max(
          1.5,
          Math.min(
            100 - leftPct,
            ((clippedEnd - clippedStart) / rangeDuration) * 100,
          ),
        );
        setCssVar(bar, "--aui-span-lane", String(lane));
        setCssVar(bar, "--aui-span-left", `${leftPct.toFixed(2)}%`);
        setCssVar(bar, "--aui-span-width", `${widthPct.toFixed(2)}%`);
      }
      setCssVar(timelineTrack, "--aui-timeline-lanes", String(usedLaneCount));
      for (const [id, bar] of bars) {
        if (visibleBarIds.has(id)) continue;
        bar.remove();
        bars.delete(id);
      }
    } else {
      bars.clear();
      timelineSection.hidden = true;
      timelineTrack.replaceChildren();
    }

    const trimmedQuery = searchQuery.trim();
    const hits = trimmedQuery
      ? searchTrajectoryRecords(projection.records, trimmedQuery)
      : [];
    const matchedIds = new Set<string>(hits.map((h) => h.record.id));
    const visibleRecords = trimmedQuery
      ? hits.map((h) => h.record)
      : filterTrajectoryRecords(projection, {
          foldDepth,
          toggledIds,
          ...(projection.hasTimeline ? { brush } : {}),
        });

    const visibleIds = new Set(visibleRecords.map((record) => record.id));
    for (const [id, mounted] of rows) {
      if (visibleIds.has(id)) continue;
      mounted.element.remove();
      rows.delete(id);
    }
    let next = viewport.firstElementChild;
    for (const record of visibleRecords) {
      const expandable = record.hasChildren && !trimmedQuery;
      let mounted = rows.get(record.id);
      if (!mounted || mounted.expandable !== expandable) {
        const replacement = createRow(record, expandable);
        if (mounted) {
          if (next === mounted.element) next = replacement.element;
          mounted.element.replaceWith(replacement.element);
        }
        mounted = replacement;
        rows.set(record.id, mounted);
      }
      if (next !== mounted.element)
        viewport.insertBefore(mounted.element, next);
      next = mounted.element.nextElementSibling;
      if (mounted.lastDepth !== record.depth) {
        mounted.lastDepth = record.depth;
        setCssVar(mounted.element, "--aui-node-depth", String(record.depth));
      }
      const matchedStr = String(matchedIds.has(record.id));
      if (mounted.lastMatched !== matchedStr) {
        mounted.lastMatched = matchedStr;
        mounted.row.dataset["matched"] = matchedStr;
      }
      if (mounted.lastKind !== record.kind) {
        mounted.lastKind = record.kind;
        mounted.row.dataset["recordKind"] = record.kind;
      }
      if (expandable) {
        const expandedStr = String(
          isTrajectoryRecordExpanded(
            record.depth,
            foldDepth,
            toggledIds.has(record.id),
          ),
        );
        if (mounted.lastExpanded !== expandedStr) {
          mounted.lastExpanded = expandedStr;
          mounted.row.ariaExpanded = expandedStr;
        }
      }
      mounted.dot.update(
        record.status ?? (record.kind === "turn" ? "done" : "idle"),
      );
      setText(mounted.title, record.title);
      setText(mounted.subtitle, record.subtitle ?? "");
      const hideSubtitle = !record.subtitle;
      if (mounted.subtitle.hidden !== hideSubtitle) {
        mounted.subtitle.hidden = hideSubtitle;
      }
      setText(mounted.duration, formatDurationMs(record.durationMs));
      const hideDuration = record.durationMs === undefined;
      if (mounted.duration.hidden !== hideDuration) {
        mounted.duration.hidden = hideDuration;
      }
    }
  };

  return {
    element: root,
    update(session, externalTurnProjection) {
      const previous = latestSession;
      if (previous?.sessionKey !== session?.sessionKey) {
        toggledIds.clear();
        brush = { startRatio: 0, endRatio: 1 };
        latestTurnProjection = null;
        if (searchQuery || searchInput.value) {
          searchQuery = "";
          searchInput.value = "";
        }
      }
      const sameRefs = <T>(a: readonly T[], b: readonly T[]) =>
        a === b ||
        (a.length === b.length && a.every((item, i) => item === b[i]));
      const nextTurnProjection = session
        ? externalTurnProjection?.sessionKey === session.sessionKey
          ? externalTurnProjection
          : projectSessionTurns(session, turnCache)
        : null;
      if (
        session &&
        previous &&
        nextTurnProjection &&
        latestTurnProjection &&
        session.sessionKey === previous.sessionKey &&
        session.phase === previous.phase &&
        session.activeTurnId === previous.activeTurnId &&
        sameRefs(nextTurnProjection.turns, latestTurnProjection.turns) &&
        sameRefs(
          nextTurnProjection.leadingEntries,
          latestTurnProjection.leadingEntries,
        ) &&
        sameRefs(session.settledInteractions, previous.settledInteractions)
      ) {
        return;
      }
      latestSession = session;
      latestTurnProjection = nextTurnProjection;
      projection =
        session && nextTurnProjection
          ? projectSessionTrajectory(session, {
              turnProjection: nextTurnProjection,
              settledInteractions: session.settledInteractions,
              turnLabel: labels?.turnLabel ?? ((index) => `Turn ${index}`),
              messageLabel:
                labels?.messageLabel ??
                ((role) =>
                  ({
                    user: "User prompt",
                    assistant: "Assistant response",
                    thought: "Reasoning",
                  })[role]),
              planLabel:
                labels?.planLabel ?? ((steps) => `Plan (${steps} steps)`),
              noticeLabel: labels?.noticeLabel ?? "Notice",
              outcomeLabel: labels?.settledOutcome ?? formatSettledOutcome,
            })
          : null;
      cachedSummaryText = projection ? computeSummaryText(projection) : "";
      cancelSearchRaf();
      render();
    },
    destroy() {
      bag.destroy();
      root.remove();
    },
  };
}
