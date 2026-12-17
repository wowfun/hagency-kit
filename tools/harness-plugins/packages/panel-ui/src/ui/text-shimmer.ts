export interface CreateTextShimmerOptions {
  readonly doc?: Document;
  readonly text: string;
  readonly active?: boolean;
  readonly className?: string;
}

export interface MountedTextShimmer {
  readonly element: HTMLSpanElement;
  setText(text: string): void;
  setActive(active: boolean): void;
}

export function createTextShimmer(
  options: CreateTextShimmerOptions,
): MountedTextShimmer {
  const doc = options.doc ?? document;
  const span = doc.createElement("span");
  span.className = options.className
    ? `aui-shimmer ${options.className}`
    : "aui-shimmer";
  span.dataset["active"] = options.active !== false ? "true" : "false";

  const content = doc.createElement("span");
  content.className = "aui-shimmer__content";
  const realText = doc.createElement("span");
  realText.className = "aui-shimmer__text";
  realText.textContent = options.text;
  content.appendChild(realText);

  const decoration = doc.createElement("span");
  decoration.className = "aui-shimmer__decoration";
  decoration.setAttribute("aria-hidden", "true");
  decoration.inert = true;
  const sweep = doc.createElement("span");
  sweep.className = "aui-shimmer__sweep";
  const highlight = doc.createElement("span");
  highlight.className = "aui-shimmer__content aui-shimmer__highlight";
  const mirrorText = doc.createElement("span");
  mirrorText.className = "aui-shimmer__text";
  mirrorText.dataset["shimmerText"] = options.text;
  highlight.appendChild(mirrorText);
  sweep.appendChild(highlight);
  decoration.appendChild(sweep);

  span.append(content, decoration);

  return {
    element: span,
    setText(text: string) {
      if (realText.textContent !== text) {
        realText.textContent = text;
        mirrorText.dataset["shimmerText"] = text;
      }
    },
    setActive(active: boolean) {
      span.dataset["active"] = active ? "true" : "false";
    },
  };
}
