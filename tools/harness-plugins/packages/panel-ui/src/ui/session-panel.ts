import { getOwnerDocument } from "@pretty-aui/core/dom";
import {
  mountChatPanel,
  resolveWorkDetailsPolicy,
  type ChatPanelLabels,
  type ChatPanelPresentation,
  type ChatPanelSlots,
  type MountChatPanelOptions,
  type MountedChatPanel,
  type WorkDetailsMode,
} from "./chat-panel.js";
import { createSegmentedControl } from "./segmented-control.js";
import {
  mountTrajectoryView,
  type MountedTrajectoryView,
  type TrajectoryViewLabels,
} from "./trajectory-view.js";

export type { WorkDetailsMode };
export { resolveWorkDetailsPolicy };
export type SessionViewMode = "chat" | "trajectory";
export type SessionPanelSlots = ChatPanelSlots;

export interface SessionPanelLabels
  extends ChatPanelLabels, TrajectoryViewLabels {
  readonly viewChat?: string;
  readonly viewTrajectory?: string;
  readonly workDetailsAria?: string;
}

export interface MountSessionPanelOptions extends MountChatPanelOptions {
  readonly enableViewToggle?: boolean;
  readonly defaultWorkDetailsMode?: WorkDetailsMode;
  readonly labels?: SessionPanelLabels;
}

export interface MountedSessionPanel extends MountedChatPanel {
  setWorkDetailsMode(mode: WorkDetailsMode): void;
  setViewMode(mode: SessionViewMode): void;
}

export function mountSessionPanel(
  options: MountSessionPanelOptions,
): MountedSessionPanel {
  const doc = getOwnerDocument(options.container);
  const labels = options.labels;
  let viewMode: SessionViewMode = "chat";
  let work = resolveWorkDetailsPolicy(
    options.defaultWorkDetailsMode ?? "detailed",
  );
  let host: HTMLElement | null = null;
  let view: MountedTrajectoryView | null = null;
  let activeSessionKey: string | null = null;
  const control =
    options.enableViewToggle === false
      ? null
      : createSegmentedControl<SessionViewMode>({
          doc,
          ariaLabel: "Session view",
          value: viewMode,
          options: [
            { value: "chat", label: labels?.viewChat ?? "Chat" },
            {
              value: "trajectory",
              label: labels?.viewTrajectory ?? "Trajectory",
            },
          ],
          onChange: setViewMode,
        });

  const panel = mountChatPanel(options, {
    ...(control ? { control: control.element } : {}),
    get work() {
      return work;
    },
    update(stage, session, projection) {
      const nextKey = session?.sessionKey ?? null;
      const sessionChanged = nextKey !== activeSessionKey;
      activeSessionKey = nextKey;
      if (!session || (viewMode === "chat" && sessionChanged)) {
        view?.update(null);
      }
      if (viewMode === "chat") {
        if (host && !host.hidden) host.hidden = true;
        return false;
      }
      if (!host) {
        host = doc.createElement("div");
        host.className = "aui-trajectory";
        stage.appendChild(host);
        view = mountTrajectoryView({
          container: host,
          ...(labels ? { labels } : {}),
        });
      }
      if (host.hidden) host.hidden = false;
      if (session) view?.update(session, projection);
      return true;
    },
  });

  function setViewMode(next: SessionViewMode) {
    if (next === viewMode) return;
    viewMode = next;
    control?.setValue(next);
    panel.refreshPresentation();
  }

  return {
    ...panel,
    setViewMode,
    setWorkDetailsMode(next) {
      if (next === work.id) return;
      work = resolveWorkDetailsPolicy(next);
      panel.refreshPresentation(true);
    },
    destroy() {
      control?.destroy();
      view?.destroy();
      panel.destroy();
    },
  };
}
