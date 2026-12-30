import { getOwnerDocument, getOverlayRoot } from "@pretty-aui/core/dom";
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
  "surface" | "resolveMountHost"
> {
  readonly content?: Node | string;
  /** Parent that owns the overlay surface; defaults to the trigger's dialog, shadow root, or document body. */
  readonly overlayParent?: ParentNode | null;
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
  const resolveMountHost = () =>
    getOverlayRoot(options.trigger, options.overlayParent);
  resolveMountHost().appendChild(surface);
  const behavior = bindPopoverBehavior({
    ...options,
    surface,
    resolveMountHost,
  });
  return {
    surface,
    behavior,
    destroy() {
      behavior.destroy();
      surface.remove();
    },
  };
}
