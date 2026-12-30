import {
  DisposeBag,
  getOwnerDocument,
  reconcileChildren,
  trackInputModality,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { createStreamScroller } from "@pretty-aui/core/scroll";
import type { SessionKey } from "@pretty-aui/session/composer";
import type {
  CardSessionSnapshot,
  CardViewStore,
} from "@pretty-aui/session/polling";
import {
  createProcessProjectionCache,
  projectSessionTurns,
  type ProcessGroup,
  type TurnEntry,
} from "@pretty-aui/session/process-groups";
import type { PendingInteraction } from "@pretty-aui/session/interaction";
import type { ViewScope } from "@pretty-aui/session/store";
import {
  createMarkdownDomView,
  type CodeBlockLabels,
  type MarkdownDomView,
} from "./code-block.js";
import {
  createSessionInteractionCard,
  type MountedInteractionCard,
  type InteractionCardLabels,
} from "./interaction-card.js";
import { createStateDot } from "./state-dot.js";
import { createTextShimmer } from "./text-shimmer.js";
import {
  createToolCard,
  type MountedToolCard,
  type ToolCardLabels,
} from "./tool-card.js";

export interface SessionCardLabels
  extends CodeBlockLabels, ToolCardLabels, InteractionCardLabels {
  readonly openPanel?: string;
  readonly interrupt?: string;
  readonly historyOmitted?: string;
  readonly workingFallback?: string;
  readonly outputTruncated?: string;
  readonly loadMoreOutput?: string;
  readonly loadingOutput?: string;
  readonly turnCancelled?: string;
  readonly turnFailed?: string;
  readonly turnDeliveryUncertain?: string;
}

export interface MountSessionCardOptions {
  readonly container: HTMLElement;
  readonly store: CardViewStore;
  readonly sessionKey: SessionKey;
  readonly pinnedTurnId?: string;
  readonly theme?: "light" | "dark" | "system" | "host";
  readonly labels?: SessionCardLabels;
  readonly onInterrupt?: (sessionKey: SessionKey, turnId?: string) => void;
  readonly onOpenPanel?: (sessionKey: SessionKey) => void;
  readonly onLoadMoreTurnOutput?: (
    sessionKey: SessionKey,
    turnId: string,
    afterByteOffset: number,
  ) => void | Promise<void>;
}

export interface MountedSessionCard extends Destroyable {
  setScope(scope: ViewScope): void;
  flushNow(): void;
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

function formatCardGroupLabel(
  group: ProcessGroup,
  labels?: SessionCardLabels,
): string {
  if (group.isStreaming) {
    if (
      group.activeActivity?.kind === "tool" &&
      group.activeActivity.toolTitle
    ) {
      return group.activeActivity.subject
        ? `${group.activeActivity.toolTitle}: ${group.activeActivity.subject}`
        : group.activeActivity.toolTitle;
    }
    return labels?.workingFallback ?? "Working…";
  }
  const steps = group.toolCount + group.thoughtCount || group.items.length;
  return steps === 1 ? "Completed 1 step" : `Completed ${steps} steps`;
}

export function mountSessionCard(
  options: MountSessionCardOptions,
): MountedSessionCard {
  const { container, store } = options;
  const doc = getOwnerDocument(container);
  const bag = new DisposeBag();
  const labels = options.labels;

  bag.add(trackInputModality(container));

  container.classList.add("aui-root", "aui-session");
  if (options.theme) container.dataset["auiTheme"] = options.theme;

  const topbar = createElement(doc, "header", "aui-session__topbar");
  const badge = createElement(doc, "span", "aui-badge");
  const controls = createElement(doc, "div", "aui-session__controls");

  let currentSessionKey: SessionKey = options.sessionKey;
  let currentPinnedTurnId: string | undefined = options.pinnedTurnId;
  let latestRunningTurnId: string | undefined = options.pinnedTurnId;
  const loadingMoreTurnKeys = new Set<string>();
  const loadMoreErrors = new Map<string, string>();
  const loadMoreButtons = new Map<string, HTMLButtonElement>();
  const loadMoreErrorElements = new Map<string, HTMLElement>();
  const turnOutcomeElements = new Map<string, HTMLElement>();

  const syncScopeState = (scope: ViewScope): void => {
    if (scope.kind === "session") {
      currentSessionKey = scope.sessionKey;
      currentPinnedTurnId = undefined;
    } else if (scope.kind === "pinned-turn") {
      currentSessionKey = scope.sessionKey;
      currentPinnedTurnId = scope.turnId;
    }
  };

  const stopButton = createElement(
    doc,
    "button",
    "aui-btn aui-btn--danger",
    labels?.interrupt ?? "Stop",
  );
  stopButton.type = "button";
  stopButton.hidden = true;
  bag.listen(stopButton, "click", () => {
    if (!bag.isDestroyed) {
      options.onInterrupt?.(
        currentSessionKey,
        currentPinnedTurnId ?? latestRunningTurnId,
      );
    }
  });
  controls.append(stopButton);

  if (options.onOpenPanel) {
    const openButton = createElement(
      doc,
      "button",
      "aui-btn",
      labels?.openPanel ?? "Open panel",
    );
    openButton.type = "button";
    bag.listen(openButton, "click", () => {
      if (!bag.isDestroyed) {
        options.onOpenPanel?.(currentSessionKey);
      }
    });
    controls.append(openButton);
  }
  topbar.append(badge, controls);

  const streamElement = createElement(doc, "div", "aui-stream");
  const streamColumn = createElement(doc, "div", "aui-stream__column");
  streamElement.appendChild(streamColumn);
  const interactionsHost = createElement(doc, "div", "aui-interactions-stack");
  container.replaceChildren(topbar, streamElement, interactionsHost);

  const scroller = createStreamScroller({ viewport: streamElement });
  bag.add(scroller);

  const projectionCache = createProcessProjectionCache();
  const markdownViews = new Map<
    string,
    { readonly root: HTMLElement; readonly view: MarkdownDomView }
  >();
  const toolViews = new Map<string, MountedToolCard>();
  const plainElements = new Map<string, HTMLElement>();
  const groupElements = new Map<
    string,
    {
      readonly details: HTMLDetailsElement;
      readonly dot: ReturnType<typeof createStateDot>;
      readonly shimmer: ReturnType<typeof createTextShimmer>;
      readonly itemsHost: HTMLDivElement;
    }
  >();
  const interactionElements = new Map<
    string,
    {
      readonly registrationKey: string | PendingInteraction;
      readonly card: MountedInteractionCard;
    }
  >();

  const clearRenderedMaps = (): void => {
    for (const entry of markdownViews.values()) entry.view.destroy();
    plainElements.clear();
    markdownViews.clear();
    for (const card of toolViews.values()) card.destroy();
    toolViews.clear();
    groupElements.clear();
    for (const entry of interactionElements.values()) entry.card.destroy();
    interactionElements.clear();
    loadMoreButtons.clear();
    loadMoreErrorElements.clear();
    loadMoreErrors.clear();
    loadingMoreTurnKeys.clear();
    turnOutcomeElements.clear();
  };

  const resetDom = (): void => {
    clearRenderedMaps();
    streamColumn.replaceChildren();
    interactionsHost.replaceChildren();
  };

  const renderCardEntry = (
    entry: TurnEntry,
    seenItemIds: Set<string>,
    seenGroupKeys: Set<string>,
  ): HTMLElement => {
    if (entry.kind === "process-group") {
      seenGroupKeys.add(entry.key);
      let g = groupElements.get(entry.key);
      if (!g) {
        const details = createElement(doc, "details", "aui-process-group");
        details.open = true;
        const bar = createElement(doc, "summary", "aui-process-group__bar");
        const dot = createStateDot({
          doc,
          state: entry.isStreaming ? "running" : "done",
        });
        const shimmer = createTextShimmer({
          doc,
          text: formatCardGroupLabel(entry, labels),
          active: entry.isStreaming,
        });
        bar.append(dot.element, shimmer.element);
        const itemsHost = createElement(doc, "div", "aui-process-group__items");
        details.append(bar, itemsHost);
        g = { details, dot, shimmer, itemsHost };
        groupElements.set(entry.key, g);
      }
      g.dot.update(
        entry.isStreaming ? "running" : entry.hasFailure ? "failed" : "done",
        entry.isStreaming,
      );
      g.shimmer.setText(formatCardGroupLabel(entry, labels));
      g.shimmer.setActive(entry.isStreaming);

      for (const item of entry.items) {
        seenItemIds.add(item.id);
        if (item.kind === "message") {
          let md = markdownViews.get(item.id);
          if (!md) {
            const root = createElement(doc, "div", "aui-msg aui-msg--thought");
            const view = createMarkdownDomView({
              container: root,
              ...(labels ? { labels } : {}),
            });
            md = { root, view };
            markdownViews.set(item.id, md);
          }
          if (md.root.parentElement !== g.itemsHost) {
            g.itemsHost.appendChild(md.root);
          }
          md.view.updateText(item.text, !item.streaming, item.contentRevision);
        } else if (item.kind === "plan") {
          let pEl = plainElements.get(item.id);
          if (!pEl) {
            pEl = createElement(doc, "ul", "aui-banner");
            plainElements.set(item.id, pEl);
          }
          pEl.replaceChildren(
            ...item.entries.map((pe) =>
              createElement(
                doc,
                "li",
                undefined,
                `[${pe.status}] ${pe.content}`,
              ),
            ),
          );
          if (pEl.parentElement !== g.itemsHost) {
            g.itemsHost.appendChild(pEl);
          }
        } else {
          let toolCard = toolViews.get(item.id);
          if (!toolCard) {
            toolCard = createToolCard({
              doc,
              item,
              ...(labels ? { labels } : {}),
            });
            toolViews.set(item.id, toolCard);
          } else {
            toolCard.update(item);
          }
          if (toolCard.element.parentElement !== g.itemsHost) {
            g.itemsHost.appendChild(toolCard.element);
          }
        }
      }
      return g.details;
    }

    if (entry.kind === "gap") {
      seenItemIds.add(entry.item.id);
      let gapEl = plainElements.get(entry.item.id);
      if (!gapEl) {
        gapEl = createElement(doc, "div", "aui-banner");
        plainElements.set(entry.item.id, gapEl);
      }
      gapEl.textContent = (
        labels?.historyOmitted ?? "{count} earlier items omitted."
      ).replace(
        "{count}",
        String(entry.item.omittedItems || entry.item.omittedEvents),
      );
      return gapEl;
    }

    if (entry.kind === "notice") {
      seenItemIds.add(entry.item.id);
      let nEl = plainElements.get(entry.item.id);
      if (!nEl) {
        nEl = createElement(doc, "div", "aui-banner");
        plainElements.set(entry.item.id, nEl);
      }
      nEl.dataset["tone"] = entry.item.tone;
      nEl.textContent = entry.item.text;
      return nEl;
    }

    if (entry.kind === "plan") {
      seenItemIds.add(entry.item.id);
      let pEl = plainElements.get(entry.item.id);
      if (!pEl) {
        pEl = createElement(doc, "ul", "aui-banner");
        plainElements.set(entry.item.id, pEl);
      }
      pEl.replaceChildren(
        ...entry.item.entries.map((pe) =>
          createElement(doc, "li", undefined, `[${pe.status}] ${pe.content}`),
        ),
      );
      return pEl;
    }

    if (entry.kind === "user") {
      seenItemIds.add(entry.item.id);
      let uEl = plainElements.get(entry.item.id);
      if (!uEl) {
        uEl = createElement(doc, "div", "aui-msg aui-msg--user");
        plainElements.set(entry.item.id, uEl);
      }
      uEl.textContent = entry.item.text;
      return uEl;
    }

    seenItemIds.add(entry.item.id);
    let md = markdownViews.get(entry.item.id);
    if (!md) {
      const root = createElement(doc, "div", "aui-msg aui-msg--assistant");
      const view = createMarkdownDomView({
        container: root,
        ...(labels ? { labels } : {}),
      });
      md = { root, view };
      markdownViews.set(entry.item.id, md);
    }
    md.view.updateText(
      entry.item.text,
      !entry.item.streaming,
      entry.item.contentRevision,
    );
    return md.root;
  };

  const DEFAULT_CARD_PHASE_LABELS: Readonly<Record<string, string>> = {
    idle: "Idle",
    starting: "Starting…",
    running: "Running",
    requires_action: "Action required",
    cancelling: "Stopping…",
    closing: "Closing…",
    closed: "Closed",
    expired: "Expired",
    failed: "Failed",
    error: "Error",
  };

  let latestCardSnapshot: CardSessionSnapshot | null = null;
  const render = (session: CardSessionSnapshot | null) => {
    latestCardSnapshot = session;
    if (!session) {
      badge.dataset["status"] = "disconnected";
      badge.textContent = labels?.statusLabel
        ? labels.statusLabel("disconnected")
        : "Disconnected";
      stopButton.hidden = true;
      resetDom();
      return;
    }
    currentSessionKey = session.sessionKey;
    badge.dataset["status"] = session.phase;
    badge.textContent = labels?.statusLabel
      ? labels.statusLabel(session.phase)
      : (DEFAULT_CARD_PHASE_LABELS[session.phase] ?? session.phase);
    stopButton.hidden = !(
      options.onInterrupt &&
      (session.phase === "running" || session.phase === "requires_action")
    );

    const projection = projectSessionTurns(session, projectionCache);
    const displayTurns = projection.turns;
    latestRunningTurnId =
      displayTurns.findLast((t) => t.status === "running")?.turnId ??
      displayTurns.at(-1)?.turnId;
    const seenItemIds = new Set<string>();
    const seenGroupKeys = new Set<string>();
    const seenLoadMoreTurns = new Set<string>();
    const seenLoadMoreErrorTurns = new Set<string>();
    const seenOutcomeTurns = new Set<string>();
    const orderedTopNodes: HTMLElement[] = [];

    for (const lead of projection.leadingEntries) {
      orderedTopNodes.push(renderCardEntry(lead, seenItemIds, seenGroupKeys));
    }
    for (const turn of displayTurns) {
      for (const entry of turn.entries) {
        orderedTopNodes.push(
          renderCardEntry(entry, seenItemIds, seenGroupKeys),
        );
      }
      const settled =
        turn.status === "completed" ||
        turn.status === "cancelled" ||
        turn.status === "failed";
      if (
        turn.deliveryUncertain ||
        turn.status === "cancelled" ||
        turn.status === "failed" ||
        (settled && !turn.isNormalCompletion)
      ) {
        seenOutcomeTurns.add(turn.turnId);
        let outcomeEl = turnOutcomeElements.get(turn.turnId);
        if (!outcomeEl) {
          outcomeEl = createElement(doc, "p", "aui-turn__outcome");
          turnOutcomeElements.set(turn.turnId, outcomeEl);
        }
        const baseOutcome = turn.deliveryUncertain
          ? (labels?.turnDeliveryUncertain ?? "Delivery uncertain")
          : turn.status === "cancelled"
            ? (labels?.turnCancelled ?? "Turn cancelled")
            : turn.status === "failed"
              ? (labels?.turnFailed ?? "Turn failed")
              : (labels?.turnFailed ?? "Turn stopped");
        const message = [baseOutcome, turn.diagnostic || turn.stopReason]
          .filter(Boolean)
          .join(" · ");
        if (outcomeEl.textContent !== message) outcomeEl.textContent = message;
        orderedTopNodes.push(outcomeEl);
      }

      const truncInfo = session.truncatedTurnOutputs?.[turn.turnId];
      if (!truncInfo) continue;
      if (!options.onLoadMoreTurnOutput) {
        const noticeKey = `trunc:${turn.turnId}`;
        seenItemIds.add(noticeKey);
        const captionText = labels?.outputTruncated ?? "Output truncated.";
        let notice = plainElements.get(noticeKey);
        if (!notice) {
          notice = createElement(doc, "p", "aui-turn__outcome", captionText);
          plainElements.set(noticeKey, notice);
        } else if (notice.textContent !== captionText) {
          notice.textContent = captionText;
        }
        orderedTopNodes.push(notice);
      } else {
        const turnBusyKey = `${session.sessionKey}\0${turn.turnId}`;
        seenLoadMoreTurns.add(turnBusyKey);
        const errMsg = loadMoreErrors.get(turnBusyKey);
        if (errMsg) {
          seenLoadMoreErrorTurns.add(turnBusyKey);
          let errBanner = loadMoreErrorElements.get(turnBusyKey);
          if (!errBanner) {
            errBanner = createElement(doc, "div", "aui-banner");
            errBanner.dataset["tone"] = "error";
            errBanner.setAttribute("role", "alert");
            loadMoreErrorElements.set(turnBusyKey, errBanner);
          }
          if (errBanner.textContent !== errMsg) errBanner.textContent = errMsg;
          orderedTopNodes.push(errBanner);
        }
        let btn = loadMoreButtons.get(turnBusyKey);
        if (!btn) {
          btn = createElement(
            doc,
            "button",
            "aui-btn aui-btn--ghost aui-turn__load-more",
          );
          btn.type = "button";
          const targetTurnId = turn.turnId;
          btn.addEventListener("click", () => {
            const latestSnap = latestCardSnapshot;
            const ownsButton = () =>
              !bag.isDestroyed && loadMoreButtons.get(turnBusyKey) === btn;
            if (!latestSnap || !ownsButton()) return;
            if (loadingMoreTurnKeys.has(turnBusyKey)) return;
            const latestInfo = latestSnap.truncatedTurnOutputs?.[targetTurnId];
            if (!latestInfo || !options.onLoadMoreTurnOutput) return;
            loadMoreErrors.delete(turnBusyKey);
            loadingMoreTurnKeys.add(turnBusyKey);
            render(latestSnap);
            void (async () => {
              try {
                await options.onLoadMoreTurnOutput!(
                  latestSnap.sessionKey,
                  targetTurnId,
                  latestInfo.nextByteOffset,
                );
              } catch (err) {
                if (ownsButton()) {
                  loadMoreErrors.set(
                    turnBusyKey,
                    err instanceof Error ? err.message : String(err),
                  );
                }
              } finally {
                if (ownsButton()) {
                  loadingMoreTurnKeys.delete(turnBusyKey);
                  render(latestCardSnapshot);
                }
              }
            })();
          });
          loadMoreButtons.set(turnBusyKey, btn);
        }
        const isBusy = loadingMoreTurnKeys.has(turnBusyKey);
        btn.disabled = isBusy;
        btn.textContent = isBusy
          ? (labels?.loadingOutput ?? "Loading…")
          : (labels?.loadMoreOutput ?? "Load more");
        orderedTopNodes.push(btn);
      }
    }

    reconcileChildren(streamColumn, orderedTopNodes);

    const pruneMap = <V>(
      map: Map<string, V>,
      keep: Set<string>,
      removeDom: (value: V, id: string) => void,
    ) => {
      for (const [id, value] of map) {
        if (!keep.has(id)) {
          removeDom(value, id);
          map.delete(id);
        }
      }
    };
    pruneMap(plainElements, seenItemIds, (element) => element.remove());
    pruneMap(markdownViews, seenItemIds, (entry) => {
      entry.view.destroy();
      entry.root.remove();
    });
    pruneMap(toolViews, seenItemIds, (toolCard) => toolCard.destroy());
    pruneMap(groupElements, seenGroupKeys, (g) => g.details.remove());
    pruneMap(turnOutcomeElements, seenOutcomeTurns, (el) => el.remove());
    pruneMap(loadMoreErrorElements, seenLoadMoreErrorTurns, (el) =>
      el.remove(),
    );
    pruneMap(loadMoreButtons, seenLoadMoreTurns, (btn, key) => {
      btn.remove();
      loadingMoreTurnKeys.delete(key);
      loadMoreErrors.delete(key);
    });

    const seenInteractionIds = new Set<string>();
    const orderedInteractionNodes: HTMLElement[] = [];
    for (const interaction of session.pendingInteractions) {
      seenInteractionIds.add(interaction.id);
      const nextRegKey = interaction.registrationId ?? interaction;
      const existing = interactionElements.get(interaction.id);
      if (existing) {
        if (existing.registrationKey === nextRegKey) {
          existing.card.update(interaction);
          orderedInteractionNodes.push(existing.card.element);
          continue;
        }
        existing.card.destroy();
        interactionElements.delete(interaction.id);
      }
      const card = createSessionInteractionCard(
        { doc, interaction, ...(labels ? { labels } : {}) },
        store,
        session.sessionKey,
        interaction.turnId ?? currentPinnedTurnId,
      );
      interactionElements.set(interaction.id, {
        registrationKey: nextRegKey,
        card,
      });
      orderedInteractionNodes.push(card.element);
    }
    pruneMap(interactionElements, seenInteractionIds, (entry) =>
      entry.card.destroy(),
    );
    reconcileChildren(interactionsHost, orderedInteractionNodes);
    scroller.notifyContentGrew();
  };

  const view = store.attachView({
    scope:
      options.pinnedTurnId !== undefined
        ? {
            kind: "pinned-turn",
            sessionKey: options.sessionKey,
            turnId: options.pinnedTurnId,
          }
        : { kind: "session", sessionKey: options.sessionKey },
    sink: {
      onHydrate(session) {
        resetDom();
        render(session);
        scroller.pinToBottom();
      },
      onFlush(batch) {
        render(batch.session);
      },
    },
  });
  bag.add(() => view.detach());

  return {
    setScope: (scope) => {
      syncScopeState(scope);
      view.setScope(scope);
    },
    flushNow: () => view.flushNow(),
    destroy: () => {
      bag.destroy();
      clearRenderedMaps();
      container.replaceChildren();
    },
  };
}
