import { getOwnerDocument } from "@pretty-aui/core/dom";
import {
  bindPopoverBehavior,
  type PopoverBehaviorHandle,
  type PopoverBehaviorOptions,
} from "@pretty-aui/core/overlays";

export function mountPopover(
  options: PopoverBehaviorOptions,
): PopoverBehaviorHandle {
  options.surface.classList.add("aui-root", "aui-popover");
  return bindPopoverBehavior(options);
}

export interface CreatePopoverOptions extends Omit<
  PopoverBehaviorOptions,
  "surface"
> {
  readonly content?: Node | string;
}

export interface MountedPopover {
  readonly surface: HTMLElement;
  readonly behavior: PopoverBehaviorHandle;
  destroy(): void;
}

export function createPopover(options: CreatePopoverOptions): MountedPopover {
  const doc = getOwnerDocument(options.trigger);
  const surface = doc.createElement("div");
  surface.className = "aui-root aui-popover";
  surface.hidden = true;
  if (typeof options.content === "string")
    surface.textContent = options.content;
  else if (options.content) surface.appendChild(options.content);
  const mountHost = options.trigger.closest("dialog") ?? doc.body;
  mountHost.appendChild(surface);

  const behavior = bindPopoverBehavior({ ...options, surface });
  return {
    surface,
    behavior,
    destroy() {
      behavior.destroy();
      surface.remove();
    },
  };
}
