export interface CreateBadgeOptions {
  readonly doc?: Document;
  readonly text: string;
  readonly status?: string;
}

export function createBadge(options: CreateBadgeOptions): HTMLSpanElement {
  const doc = options.doc ?? document;
  const badge = doc.createElement("span");
  badge.className = "aui-badge";
  badge.textContent = options.text;
  if (options.status) badge.dataset["status"] = options.status;
  return badge;
}
