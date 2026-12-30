export type SemanticDotState =
  | "idle"
  | "active"
  | "running"
  | "starting"
  | "in_progress"
  | "preparing"
  | "completed"
  | "success"
  | "requires_action"
  | "warn"
  | "cancelling"
  | "stopped"
  | "failed"
  | "error"
  | "auto_denied"
  | "done";

function isOngoingDotState(state: string): boolean {
  return (
    state === "active" ||
    state === "running" ||
    state === "starting" ||
    state === "in_progress" ||
    state === "preparing"
  );
}

export interface CreateStateDotOptions {
  readonly doc?: Document;
  readonly state?: SemanticDotState | string;
  readonly pulse?: boolean;
  readonly ariaLabel?: string;
}

export interface MountedStateDot {
  readonly element: HTMLSpanElement;
  update(state: SemanticDotState | string, pulse?: boolean): void;
}

const ONGOING_PERIOD_MS = 3_000;

export function createStateDot(
  options: CreateStateDotOptions = {},
): MountedStateDot {
  const doc = options.doc ?? document;
  const dot = doc.createElement("span");
  dot.className = "aui-state-dot";

  let spinnerMounted = false;
  const ensureSpinnerSubtree = (): void => {
    if (spinnerMounted) return;
    spinnerMounted = true;

    const track = doc.createElement("span");
    track.className = "aui-state-dot__track";
    const rotor = doc.createElement("span");
    rotor.className = "aui-state-dot__rotor";

    const clipLeft = doc.createElement("span");
    clipLeft.className = "aui-state-dot__clip";
    clipLeft.dataset["side"] = "left";
    const arcLeft = doc.createElement("span");
    arcLeft.className = "aui-state-dot__arc";
    clipLeft.appendChild(arcLeft);

    const clipRight = doc.createElement("span");
    clipRight.className = "aui-state-dot__clip";
    clipRight.dataset["side"] = "right";
    const arcRight = doc.createElement("span");
    arcRight.className = "aui-state-dot__arc";
    clipRight.appendChild(arcRight);

    rotor.append(clipLeft, clipRight);
    dot.append(track, rotor);
  };

  if (options.ariaLabel) {
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", options.ariaLabel);
  } else {
    dot.setAttribute("aria-hidden", "true");
  }

  let wasOngoing = false;
  let lastState: string | undefined;
  let lastPulse: boolean | undefined;

  const update = (state: SemanticDotState | string, pulse?: boolean): void => {
    const ongoing = isOngoingDotState(state);
    const shouldPulse = Boolean(pulse && !ongoing);
    if (state === lastState && shouldPulse === lastPulse) {
      return;
    }
    if (state !== lastState) {
      lastState = state;
      dot.dataset["state"] = state;
    }
    if (ongoing) {
      ensureSpinnerSubtree();
      if (!wasOngoing) {
        dot.dataset["ongoing"] = "true";
        dot.style.setProperty(
          "--aui-state-dot-phase",
          `-${Date.now() % ONGOING_PERIOD_MS}ms`,
        );
      }
    } else if (wasOngoing) {
      delete dot.dataset["ongoing"];
    }
    wasOngoing = ongoing;
    if (shouldPulse !== lastPulse) {
      lastPulse = shouldPulse;
      dot.dataset["pulse"] = shouldPulse ? "true" : "false";
    }
  };

  update(options.state ?? "idle", options.pulse);
  return { element: dot, update };
}
