import {
  createNoticeTimer,
  type NoticeTimerHandle,
} from "@pretty-aui/core/controls";
import type { Destroyable } from "@pretty-aui/core/dom";

export type BannerTone = "info" | "warn" | "error";

export interface BannerLabels {
  readonly dismiss?: string;
}

export interface CreateBannerOptions {
  readonly doc?: Document;
  readonly text: string;
  readonly tone?: BannerTone;
  readonly dismissible?: boolean;
  readonly durationMs?: number;
  readonly labels?: BannerLabels;
  readonly onDismiss?: () => void;
}

export interface MountedBanner extends Destroyable {
  readonly element: HTMLElement;
  readonly timer: NoticeTimerHandle | null;
}

export function createBanner(options: CreateBannerOptions): MountedBanner {
  const doc = options.doc ?? document;
  const tone = options.tone ?? "info";
  const banner = doc.createElement("div");
  banner.className = "aui-banner";
  banner.dataset["tone"] = tone;
  banner.setAttribute("role", tone === "error" ? "alert" : "status");

  const span = doc.createElement("span");
  span.textContent = options.text;
  banner.appendChild(span);

  let timer: NoticeTimerHandle | null = null;
  const dismiss = () => {
    timer?.destroy();
    banner.remove();
    options.onDismiss?.();
  };

  if (options.dismissible) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "aui-btn";
    btn.textContent = options.labels?.dismiss ?? "Dismiss";
    btn.addEventListener("click", dismiss);
    banner.appendChild(btn);
  }

  if (options.durationMs && options.durationMs > 0) {
    timer = createNoticeTimer({
      durationMs: options.durationMs,
      surface: banner,
      onDismiss: dismiss,
    });
  }

  return {
    element: banner,
    timer,
    destroy() {
      timer?.destroy();
      banner.remove();
    },
  };
}
