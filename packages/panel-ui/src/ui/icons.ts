const SVG_NS = "http://www.w3.org/2000/svg";

export type IconName =
  | "chevron-right"
  | "chevron-down"
  | "triangle-right-fill"
  | "arrow-down"
  | "arrow-up"
  | "copy"
  | "check"
  | "close"
  | "edit"
  | "square-pen"
  | "plus"
  | "image"
  | "stop"
  | "spinner"
  | "search"
  | "terminal"
  | "file"
  | "file-code"
  | "file-markdown"
  | "file-image"
  | "file-json"
  | "file-text"
  | "files"
  | "chat"
  | "diff"
  | "globe"
  | "sliders"
  | "list"
  | "think"
  | "archive"
  | "unarchive"
  | "pin"
  | "pin-filled"
  | "more"
  | "history"
  | "clock"
  | "retry"
  | "new-chat"
  | "link"
  | "lock"
  | "prompt"
  | "folder"
  | "folder-open"
  | "folder-plus"
  | "sidebar-left"
  | "panel-right"
  | "maximize"
  | "minimize"
  | "compass"
  | "preview"
  | "eye"
  | "eye-off"
  | "wrap"
  | "save"
  | "undo"
  | "agent";

function buildSvg(
  doc: Document,
  d: string,
  size = 14,
  className?: string,
): SVGSVGElement {
  const s = String(size);
  const svg = doc.createElementNS(SVG_NS, "svg");
  const attrs: Record<string, string> = {
    viewBox: "0 0 16 16",
    width: s,
    height: s,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    class: className ? `aui-icon ${className}` : "aui-icon",
  };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.appendChild(path);
  return svg;
}

export function createChevronRightIcon(
  doc: Document = document,
  size = 12,
): SVGSVGElement {
  return buildSvg(doc, "M6 4l4 4-4 4", size);
}

const ICON_PATHS: Record<IconName, string> = {
  "chevron-right": "M6 4l4 4-4 4",
  "chevron-down":
    "M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6",
  "triangle-right-fill":
    "M5.5 4.5C5.5 4.40714 5.52586 4.31612 5.57467 4.23713C5.62349 4.15815 5.69334 4.09431 5.77639 4.05279C5.85945 4.01126 5.95242 3.99368 6.0449 4.00202C6.13738 4.01036 6.22572 4.04429 6.3 4.1L10.967 7.6C11.0291 7.64657 11.0795 7.70697 11.1142 7.77639C11.1489 7.84582 11.167 7.92238 11.167 8C11.167 8.07762 11.1489 8.15418 11.1142 8.22361C11.0795 8.29303 11.0291 8.35343 10.967 8.4L6.3 11.9C6.22572 11.9557 6.13738 11.9896 6.0449 11.998C5.95242 12.0063 5.85945 11.9887 5.77639 11.9472C5.69334 11.9057 5.62349 11.8419 5.57467 11.7629C5.52586 11.6839 5.5 11.5929 5.5 11.5V4.5Z",
  "arrow-down": "M8 3v10M4 9l4 4 4-4",
  "arrow-up": "M8 13V3M4 7l4-4 4 4",
  copy: "M6 6h7v7H6zM3 10V3h7",
  check: "M3.5 8.5l3 3 6-6.5",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  edit: "M3 13h2.4l7.1-7.1a1.4 1.4 0 0 0 0-2l-.4-.4a1.4 1.4 0 0 0-2 0L3 10.6V13zM9.2 4.4l2.4 2.4M8.5 13H13.5",
  "square-pen":
    "M8 2H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8M8 8l6-6",
  plus: "M8 3.5v9M3.5 8h9",
  image: "M2.5 3.5h11v9h-11zM2.5 10l3-3 2.5 2.5 2-2 3.5 3.5",
  stop: "M5.25 3.5h5.5A1.75 1.75 0 0 1 12.5 5.25v5.5a1.75 1.75 0 0 1-1.75 1.75h-5.5A1.75 1.75 0 0 1 3.5 10.75v-5.5A1.75 1.75 0 0 1 5.25 3.5z",
  spinner: "M8 2a6 6 0 0 1 6 6",
  search: "M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM10 10l3 3",
  terminal: "M3 5l3 3-3 3M8 11h5",
  file: "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3",
  "file-code":
    "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M6.8 8.2 5.4 9.6l1.4 1.4M9.2 8.2l1.4 1.4-1.4 1.4",
  "file-markdown":
    "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M5.6 11V8l1.2 1.5L8 8v3M10 8v3m0 0-1-1m1 1 1-1",
  "file-image":
    "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M5.4 11.4 7.1 9.6l1.3 1.2 1.2-1.2 1.4 1.8",
  "file-json":
    "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M6.7 7.8c-.5 0-.8.3-.8.8v.4c0 .3-.2.5-.5.5.3 0 .5.2.5.5v.4c0 .5.3.8.8.8M9.3 7.8c.5 0 .8.3.8.8v.4c0 .3.2.5.5.5-.3 0-.5.2-.5.5v.4c0 .5-.3.8-.8.8",
  "file-text": "M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M5.8 8.3h4.4M5.8 10.6h3.2",
  files: "M5.5 2.5h5l2.5 2.5v6.5h-7.5zM10.5 2.5v2.5H13M3 5.5v8h7.5",
  chat: "M2.8 4.2A1.7 1.7 0 0 1 4.5 2.5h7a1.7 1.7 0 0 1 1.7 1.7v5.3a1.7 1.7 0 0 1-1.7 1.7H6.6L3.4 13.5v-2.3h-.1a1.7 1.7 0 0 1-.5-1.7z",
  diff: "M5 5h6M8 2v6M5 12h6",
  globe: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM2 8h12M8 2c1.8 1.8 1.8 10.2 0 12",
  sliders: "M3 5h10M3 11h10M6 3.5v3M10 9.5v3",
  list: "M4 4.5h9M4 8h9M4 11.5h9",
  retry: "M13 3v4H9M12.8 6.5A5.2 5.2 0 1 0 13 10",
  "new-chat":
    "M2.37091 11.2501C1.58745 9.89288 1.32067 8.29835 1.61969 6.76006C1.91872 5.22177 2.76342 3.8433 3.99826 2.87846C5.2331 1.91362 6.77494 1.42737 8.33988 1.50925C9.90482 1.59113 11.3875 2.23562 12.5149 3.32406C13.6425 4.41269 14.3387 5.87206 14.4754 7.4334C14.612 8.99474 14.18 10.5529 13.2587 11.8209C12.3375 13.0888 10.9891 13.9813 9.46194 14.3337C8.18691 14.628 6.85895 14.5294 5.64989 14.0605C5.1712 13.8748 4.76962 13.4932 4.26534 13.3967C3.67413 13.2835 2.95257 13.5598 2.03794 14.3337M8 5V11M5 8H11",
  lock: "M5 7V5a3 3 0 0 1 6 0v2M4 7h8a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM8 10v1",
  link: "M6.5 9.5l3-3M6 6l2-2a3 3 0 0 1 4.3 4.3l-2 2M10 10l-2 2a3 3 0 0 1-4.3-4.3l2-2",
  prompt: "M2.5 3.5h11v7h-6L4 13v-2.5H2.5zM5 6h6M5 8h4",
  think:
    "M10.2854 5.71481C12.9673 8.39663 14.1182 11.5938 12.8562 12.8559C11.5942 14.1179 8.39706 12.9669 5.71518 10.2851C3.03333 7.60323 1.88236 4.40608 3.14441 3.14403C4.40644 1.882 7.6036 3.03297 10.2854 5.71481ZM10.2854 10.2851C7.6036 12.9669 4.40644 14.1179 3.14441 12.8559C1.88236 11.5938 3.03333 8.39663 5.71518 5.71481C8.39706 3.03297 11.5942 1.882 12.8562 3.14403C14.1182 4.40608 12.9673 7.60323 10.2854 10.2851Z",
  archive: "M2 3h12v3H2zM3.2 6v7h9.6V6M6.4 8.5h3.2",
  unarchive: "M2 3h12v3H2zM3.2 6v7h9.6V6M8 11.5V8M6.4 9.6 8 8l1.6 1.6",
  pin: "m8.5 2.5 5 5-1.8.2-2 2 .1 1.9-2.7-1.5-3.7 3.7M7.1 10.1 4.4 7.4l1.9.1 2-2z",
  "pin-filled":
    "M8.6 2.1a.6.6 0 0 1 .85 0l4.45 4.45a.6.6 0 0 1-.35 1.02l-1.5.17-1.75 1.75.08 1.56a.6.6 0 0 1-.9.55L7.1 10.25 3.65 13.7a.6.6 0 1 1-.85-.85l3.45-3.45-1.35-2.38a.6.6 0 0 1 .55-.9l1.56.08 1.75-1.75.17-1.5a.6.6 0 0 1 .17-.35Z",
  more: "M3 8h.4M7.8 8h.4M12.6 8h.4",
  history: "M2 4v4h4M2.3 7.4a5.8 5.8 0 1 1 1.2 4.5M8 4.7v3.5l2.4 1.5",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2.2 1.3",
  folder:
    "M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059ZM3.63501 7.66614H12.3647",
  "folder-open":
    "M13.6491 6.69446C14.6346 6.69453 15.3522 7.62895 15.0983 8.58118L13.9245 12.9845C13.7494 13.6412 13.1539 14.0988 12.4743 14.0988H2.35126C1.36574 14.0988 0.648153 13.1643 0.902044 12.212L2.07587 7.80774C2.25102 7.15128 2.84567 6.69455 3.52509 6.69446H13.6491ZM3.52509 7.69446C3.29865 7.69455 3.10004 7.84674 3.04169 8.06555L1.86786 12.4698C1.78345 12.7872 2.02285 13.0988 2.35126 13.0988H12.4743C12.7007 13.0988 12.8992 12.9463 12.9577 12.7277L14.1325 8.32336C14.2171 8.00598 13.9776 7.69453 13.6491 7.69446H3.52509ZM4.7666 1.90137C5.13227 1.90144 5.48571 2.03525 5.75977 2.27734L7.27246 3.61328C7.36379 3.69382 7.48174 3.73828 7.60352 3.73828H12.3994C13.2276 3.73841 13.8993 4.41005 13.8994 5.23828V6.7168C13.8183 6.70327 13.735 6.69436 13.6494 6.69434H12.8994V5.23828C12.8993 4.96233 12.6754 4.73841 12.3994 4.73828H7.60352C7.23781 4.73828 6.88446 4.60438 6.61035 4.3623L5.09766 3.02637C5.00636 2.94576 4.88838 2.90144 4.7666 2.90137H2.0498C1.77366 2.90137 1.5498 3.12523 1.5498 3.40137V9.78223L0.902344 12.2119C0.648452 13.1642 1.36604 14.0986 2.35156 14.0986H2.0498C1.2214 14.0986 0.549838 13.427 0.549805 12.5986V3.40137C0.549805 2.57294 1.22138 1.90137 2.0498 1.90137H4.7666Z",
  "folder-plus":
    "M2 4.5A1 1 0 0 1 3 3.5h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM8 7v3.5M6.25 8.75h3.5",
  "sidebar-left": "M2.5 3h11v10h-11zM6 3v10",
  "panel-right": "M2.5 3h11v10h-11zM10 3v10",
  maximize:
    "M2.5 5.5v-2a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2",
  minimize: "M9.5 2.5v3a1 1 0 0 0 1 1h3M6.5 13.5v-3a1 1 0 0 0-1-1h-3",
  compass: "M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM10.4 5.6 9 9l-3.4 1.4L7 7z",
  preview: "M2.5 3h11v10h-11zM5 5.75h2.5v2.5H5zM9.5 6h2M9.5 8.25h2M5 10.5h6.5",
  eye: "M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z",
  "eye-off":
    "M2.5 2.5l11 11M6.6 4a6.4 6.4 0 0 1 1.4-.2c3.9 0 6.2 4.2 6.2 4.2a11.3 11.3 0 0 1-2.1 2.6M4.2 5.4A11.4 11.4 0 0 0 1.8 8s2.3 4.2 6.2 4.2c.8 0 1.6-.2 2.3-.5M6.7 6.7a1.8 1.8 0 0 0 2.6 2.6",
  wrap: "M2.5 4.5h11M2.5 8h8.5a2 2 0 0 1 0 4H8M9.5 10.5 8 12l1.5 1.5M2.5 11.5h3",
  save: "M3 2.5h8.2L13 4.3V13a.5.5 0 0 1-.5.5h-9A.5.5 0 0 1 3 13V2.5zM5.5 2.5v3.5h4.5V2.5M5.5 13.5v-4h5v4",
  undo: "M5 6.5H2.5V4M2.7 6.3A5.2 5.2 0 1 1 4.5 12",
  agent:
    "M8 2v2M4.5 4h7A1.5 1.5 0 0 1 13 5.5v6a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11.5v-6A1.5 1.5 0 0 1 4.5 4zM6 8h.5M9.5 8h.5M6 10.5h4",
};

const FILLED_ICONS: ReadonlySet<IconName> = new Set<IconName>([
  "stop",
  "triangle-right-fill",
  "folder-open",
  "pin-filled",
]);

const CODE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "sql",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "vue",
  "svelte",
  "astro",
  "lua",
  "zig",
  "dart",
  "ex",
  "exs",
  "clj",
  "scala",
  "r",
]);

const MARKDOWN_FILE_EXTENSIONS = new Set(["md", "mdx", "markdown", "mkd"]);

const IMAGE_FILE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "avif",
  "bmp",
  "svg",
]);

const JSON_CONFIG_FILE_EXTENSIONS = new Set([
  "json",
  "jsonc",
  "json5",
  "yaml",
  "yml",
  "toml",
  "ini",
  "env",
]);

const TEXT_FILE_EXTENSIONS = new Set(["txt", "log", "csv", "tsv", "rtf"]);

const CODE_FILE_BASENAMES = new Set(["dockerfile", "makefile", "rakefile"]);

export function classifyFileIcon(nameOrPath: string): IconName {
  const normalized = nameOrPath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const lower = base.toLowerCase();
  if (CODE_FILE_BASENAMES.has(lower)) return "file-code";
  if (lower.startsWith(".env")) return "file-json";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "file";
  const ext = lower.slice(dot + 1);
  if (MARKDOWN_FILE_EXTENSIONS.has(ext)) return "file-markdown";
  if (IMAGE_FILE_EXTENSIONS.has(ext)) return "file-image";
  if (JSON_CONFIG_FILE_EXTENSIONS.has(ext)) return "file-json";
  if (CODE_FILE_EXTENSIONS.has(ext)) return "file-code";
  if (TEXT_FILE_EXTENSIONS.has(ext)) return "file-text";
  return "file";
}

export interface CreateIconOptions {
  readonly doc?: Document;
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string;
}

export function createIcon(options: CreateIconOptions): SVGSVGElement {
  const svg = buildSvg(
    options.doc ?? document,
    ICON_PATHS[options.name],
    options.size,
    options.className,
  );
  if (
    options.name === "new-chat" ||
    options.name === "think" ||
    options.name === "chevron-down" ||
    options.name === "folder"
  ) {
    svg.setAttribute("stroke-width", "1");
    svg.setAttribute("stroke-linecap", "butt");
    svg.firstElementChild?.setAttribute("vector-effect", "non-scaling-stroke");
  }
  if (FILLED_ICONS.has(options.name)) {
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("stroke", "none");
  }
  if (options.name === "folder-open") {
    const flap = svg.ownerDocument.createElementNS(SVG_NS, "path");
    flap.setAttribute(
      "d",
      "M2.55912 7.93683C2.67584 7.49906 3.0723 7.19446 3.52536 7.19446H13.6491C14.3061 7.19446 14.7846 7.81725 14.6153 8.45209L13.4411 12.856C13.3244 13.2938 12.9279 13.5984 12.4748 13.5984H2.35113C1.69411 13.5984 1.21562 12.9756 1.38489 12.3407L2.55912 7.93683Z",
    );
    flap.setAttribute("fill", "currentColor");
    flap.setAttribute("opacity", "0.16");
    svg.prepend(flap);
  }
  if (options.name === "spinner") {
    svg.classList.add("aui-icon--spinner");
    svg.setAttribute("stroke-width", "2");
    const track = svg.ownerDocument.createElementNS(SVG_NS, "circle");
    track.setAttribute("cx", "8");
    track.setAttribute("cy", "8");
    track.setAttribute("r", "6");
    track.setAttribute("fill", "none");
    track.setAttribute("stroke", "currentColor");
    track.setAttribute("stroke-opacity", "0.35");
    track.setAttribute("stroke-width", "2");
    svg.prepend(track);
  }
  if (options.name === "chevron-down") svg.setAttribute("viewBox", "1 1 14 14");
  if (options.name === "think") {
    svg.setAttribute("viewBox", ".75 .75 14.5 14.5");
    const dot = svg.ownerDocument.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", "8");
    dot.setAttribute("cy", "8");
    dot.setAttribute("r", ".86");
    dot.setAttribute("stroke", "none");
    dot.setAttribute("fill", "currentColor");
    svg.append(dot);
  }
  return svg;
}

export function setButtonIcon(
  button: HTMLButtonElement,
  name: IconName,
  label: string,
): void {
  button.classList.add("aui-btn--icon");
  button.setAttribute("aria-label", label);
  button.title = label;
  if (button.dataset["icon"] !== name) {
    button.replaceChildren(
      createIcon({ doc: button.ownerDocument, name, size: 16 }),
    );
    button.dataset["icon"] = name;
  }
}
