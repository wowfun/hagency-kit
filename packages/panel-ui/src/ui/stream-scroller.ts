import { DisposeBag, getOwnerDocument } from "@pretty-aui/core/dom";
import {
  createStreamScroller,
  type StreamScrollerHandle,
  type StreamScrollerOptions,
} from "@pretty-aui/core/scroll";

import { setButtonIcon } from "./icons.js";

export interface StreamScrollerLabels {
  readonly jumpToLatest?: string;
}

export interface MountStreamScrollerOptions extends StreamScrollerOptions {
  readonly labels?: StreamScrollerLabels;
}

export function mountStreamScroller(
  options: MountStreamScrollerOptions,
): StreamScrollerHandle {
  const doc = getOwnerDocument(options.viewport);
  const bag = new DisposeBag();
  const jumpBtn = doc.createElement("button");
  jumpBtn.type = "button";
  jumpBtn.className = "aui-to-bottom";
  setButtonIcon(
    jumpBtn,
    "chevron-down",
    options.labels?.jumpToLatest ?? "Jump to latest",
  );
  jumpBtn.hidden = true;
  options.viewport.parentElement?.appendChild(jumpBtn);

  const scroller = createStreamScroller({
    ...options,
    onPinChange: (pinned) => {
      jumpBtn.hidden = pinned;
      options.onPinChange?.(pinned);
    },
  });
  bag.add(scroller);
  bag.listen(jumpBtn, "click", () => scroller.pinToBottom("smooth"));
  bag.add(() => jumpBtn.remove());

  return {
    isPinned: () => scroller.isPinned(),
    canScrollUp: () => scroller.canScrollUp(),
    canScrollDown: () => scroller.canScrollDown(),
    pinToBottom: (b) => scroller.pinToBottom(b),
    notifyContentGrew: () => scroller.notifyContentGrew(),
    capturePrependAnchor: () => scroller.capturePrependAnchor(),
    restorePrependAnchor: (anchor) => scroller.restorePrependAnchor(anchor),
    destroy: () => bag.destroy(),
  };
}
