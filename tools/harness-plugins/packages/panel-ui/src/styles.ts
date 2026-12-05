export const SHARED_STYLES = `
:root {
  color-scheme: dark light;
  --bg-1: var(--color-background-primary, #14161a);
  --bg-2: var(--color-background-secondary, #1c1f26);
  --bg-3: var(--color-background-tertiary, #252933);
  --bg-info: var(--color-background-info, rgba(59, 130, 246, 0.14));
  --bg-warn: var(--color-background-warning, rgba(245, 158, 11, 0.15));
  --bg-ok: var(--color-background-success, rgba(16, 185, 129, 0.15));
  --bg-err: var(--color-background-danger, rgba(239, 68, 68, 0.15));
  --fg-1: var(--color-text-primary, #eceff4);
  --fg-2: var(--color-text-secondary, #a3acb9);
  --fg-3: var(--color-text-tertiary, #758091);
  --fg-info: var(--color-text-info, #60a5fa);
  --fg-warn: var(--color-text-warning, #fbbf24);
  --fg-ok: var(--color-text-success, #34d399);
  --fg-err: var(--color-text-danger, #f87171);
  --bd-1: var(--color-border-primary, rgba(255, 255, 255, 0.12));
  --bd-2: var(--color-border-secondary, rgba(255, 255, 255, 0.07));
  --ring: var(--color-ring-primary, #60a5fa);
  --font: var(--font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-1);
  color: var(--fg-1);
  font-family: var(--font);
  font-size: 13px;
  line-height: 1.48;
  -webkit-font-smoothing: antialiased;
}

button, input, select, textarea {
  font-family: inherit;
  font-size: inherit;
  color: inherit;
}

button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, a:focus-visible, summary:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.card-shell {
  border: 1px solid var(--bd-1);
  border-radius: 10px;
  background: var(--bg-2);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.row-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
}
.status-starting, .status-running { background: var(--fg-info); box-shadow: 0 0 0 3px var(--bg-info); }
.status-requires_action { background: var(--fg-warn); box-shadow: 0 0 0 3px var(--bg-warn); }
.status-completed, .status-idle { background: var(--fg-ok); }
.status-failed { background: var(--fg-err); }
.status-closing, .status-closed { background: var(--fg-3); }

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-3);
  color: var(--fg-2);
  border: 1px solid var(--bd-2);
  white-space: nowrap;
}
.pill-info { background: var(--bg-info); color: var(--fg-info); }
.pill-warn { background: var(--bg-warn); color: var(--fg-warn); }
.pill-ok { background: var(--bg-ok); color: var(--fg-ok); }
.pill-err { background: var(--bg-err); color: var(--fg-err); }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--bd-1);
  background: var(--bg-3);
  color: var(--fg-1);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.12s ease;
}
.btn:hover:not(:disabled) { opacity: 0.9; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary { background: var(--fg-info); color: #0b101b; border-color: transparent; font-weight: 600; }
.btn-ok { background: var(--bg-ok); color: var(--fg-ok); border-color: rgba(52, 211, 153, 0.3); }
.btn-danger { background: var(--bg-err); color: var(--fg-err); border-color: rgba(248, 113, 113, 0.3); }
.btn-ghost { background: transparent; border-color: transparent; color: var(--fg-2); }
.btn-ghost:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-1); }

.panel-layout {
  display: flex;
  flex-direction: column;
  height: 100vh;
  max-height: 100vh;
  overflow: hidden;
}

.panel-header {
  padding: 10px 14px;
  border-bottom: 1px solid var(--bd-1);
  background: var(--bg-2);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.panel-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.panel-footer {
  padding: 10px 14px;
  border-top: 1px solid var(--bd-1);
  background: var(--bg-2);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.banner {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.banner-warn { border-color: rgba(251, 191, 36, 0.35); background: var(--bg-warn); }
.banner-err { border-color: rgba(248, 113, 113, 0.35); background: var(--bg-err); }
.banner-info { border-color: rgba(96, 165, 250, 0.35); background: var(--bg-info); }

.turn-block {
  border: 1px solid var(--bd-2);
  border-radius: 8px;
  background: var(--bg-2);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

details.trace-fold {
  border-radius: 6px;
  background: var(--bg-3);
  padding: 5px 9px;
  border: 1px solid var(--bd-2);
}
details.trace-fold > summary {
  cursor: pointer;
  color: var(--fg-2);
  font-size: 12px;
  user-select: none;
}
.trace-body {
  margin-top: 6px;
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--fg-2);
  max-height: 220px;
  overflow-y: auto;
}

.gap-marker {
  text-align: center;
  font-size: 11px;
  color: var(--fg-3);
  padding: 4px 8px;
  border: 1px dashed var(--bd-1);
  border-radius: 6px;
}

.tier-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 8px;
}
.tier-card {
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--bd-1);
  background: var(--bg-3);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tier-card.selected {
  border-color: var(--fg-info);
  background: var(--bg-info);
}
.tier-card:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.tier-title { font-weight: 600; font-size: 12px; }
.tier-desc { font-size: 11px; color: var(--fg-2); }

.field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--fg-2);
}
.input-ctrl {
  width: 100%;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--fg-1);
}

.session-item {
  border: 1px solid var(--bd-1);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--bg-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.md-root { display: flex; flex-direction: column; gap: 6px; word-break: break-word; }
.md-p { margin: 0; }
.md-h1, .md-h2, .md-h3 { margin: 4px 0 2px; font-weight: 600; }
.md-h1 { font-size: 15px; }
.md-h2 { font-size: 14px; }
.md-h3 { font-size: 13px; }
.md-list { margin: 0; padding-left: 18px; }
.md-quote { margin: 0; padding-left: 10px; border-left: 3px solid var(--bd-1); color: var(--fg-2); }
.md-inline-code { font-family: var(--mono); font-size: 11.5px; padding: 1px 4px; border-radius: 4px; background: var(--bg-3); }
.md-code-wrap { border: 1px solid var(--bd-1); border-radius: 6px; overflow: hidden; background: var(--bg-1); }
.md-code-lang { font-size: 10.5px; color: var(--fg-3); padding: 3px 8px; border-bottom: 1px solid var(--bd-2); font-family: var(--mono); }
.md-pre { margin: 0; padding: 8px 10px; overflow-x: auto; font-family: var(--mono); font-size: 11.5px; }
.md-link { color: var(--fg-info); text-decoration: underline; cursor: pointer; }
.md-file-btn { display: inline; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--bd-1); background: var(--bg-3); color: var(--fg-info); font-family: var(--mono); font-size: 11.5px; cursor: pointer; }
.md-blocked-link { color: var(--fg-3); text-decoration: line-through; }
`;
