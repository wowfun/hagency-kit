export const BASE_CARD_STYLES = `
:root {
  color-scheme: dark light;
  --bg-1: var(--color-background-primary, #14161a);
  --bg-2: var(--color-background-secondary, #1c1f26);
  --bg-3: var(--color-background-tertiary, #252933);
  --bg-info: var(--color-background-info, rgba(59,130,246,.14));
  --bg-warn: var(--color-background-warning, rgba(245,158,11,.15));
  --bg-ok: var(--color-background-success, rgba(16,185,129,.15));
  --bg-err: var(--color-background-danger, rgba(239,68,68,.15));
  --fg-1: var(--color-text-primary, #eceff4);
  --fg-2: var(--color-text-secondary, #a3acb9);
  --fg-3: var(--color-text-tertiary, #758091);
  --fg-info: var(--color-text-info, #60a5fa);
  --fg-warn: var(--color-text-warning, #fbbf24);
  --fg-ok: var(--color-text-success, #34d399);
  --fg-err: var(--color-text-danger, #f87171);
  --bd-1: var(--color-border-primary, rgba(255,255,255,.12));
  --bd-2: var(--color-border-secondary, rgba(255,255,255,.07));
  --ring: var(--color-ring-primary, #60a5fa);
  --font: var(--font-sans, system-ui, -apple-system, 'Segoe UI', sans-serif);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  max-width: 100%;
  overflow-x: hidden;
  background: var(--bg-1);
  color: var(--fg-1);
  font: 13px/1.48 var(--font);
  -webkit-font-smoothing: antialiased;
}
:is(button, input, select, textarea) { font: inherit; color: inherit; }

:is(button, input, select, textarea, a, summary):focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.card-shell, .banner, .field-group, .md-root, .md-code-wrap, .md-pre, details.trace-fold {
  min-width: 0;
  max-width: 100%;
}
.card-shell, .banner, .field-group, .md-root { display: flex; flex-direction: column; }
.row-between, .row-inline { display: flex; align-items: center; flex-wrap: wrap; min-width: 0; }
.banner, details.trace-fold > summary, .trace-body, .md-root, .md-inline-code, .md-link, .md-file-btn {
  overflow-wrap: anywhere;
  word-break: break-word;
}

.card-shell {
  border: 1px solid var(--bd-1);
  border-radius: 10px;
  background: var(--bg-2);
  padding: 12px 14px;
  gap: 10px;
}

.row-between { justify-content: space-between; gap: 8px; }
.row-inline { gap: 6px; }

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
.status-cancelled { background: var(--fg-warn); }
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
}
.btn:hover:not(:disabled) { opacity: .9; }
.btn:disabled { opacity: .45; cursor: not-allowed; }
.btn-primary { background: var(--fg-info); color: #0b101b; border-color: transparent; font-weight: 600; }
.btn-ok { background: var(--bg-ok); color: var(--fg-ok); border-color: rgba(52,211,153,.3); }
.btn-danger { background: var(--bg-err); color: var(--fg-err); border-color: rgba(248,113,113,.3); }
.btn-ghost { background: none; border-color: transparent; color: var(--fg-2); }
.btn-ghost:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-1); }

.banner {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  gap: 8px;
}
.banner-warn { border-color: rgba(251,191,36,.35); background: var(--bg-warn); }
.banner-err { border-color: rgba(248,113,113,.35); background: var(--bg-err); }
.banner-info { border-color: rgba(96,165,250,.35); background: var(--bg-info); }

details.trace-fold {
  border: 1px solid var(--bd-2);
  border-radius: 6px;
  background: var(--bg-3);
  padding: 5px 9px;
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
  color: var(--fg-2);
  max-height: 220px;
  overflow-y: auto;
  overflow-x: hidden;
}

.field-group { gap: 5px; }
.field-label { font-size: 11.5px; font-weight: 600; color: var(--fg-2); }
.input-ctrl {
  width: 100%;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--fg-1);
}

.md-root { gap: 6px; }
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
.md-file-btn { display: inline; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--bd-1); background: var(--bg-3); color: var(--fg-info); font-family: var(--mono); font-size: 11.5px; cursor: pointer; text-align: left; }
.md-blocked-link { color: var(--fg-3); text-decoration: line-through; }
`;

export const PANEL_EXTRA_STYLES = `
.turn-block {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--bd-2);
  border-radius: 8px;
  background: var(--bg-2);
  padding: 10px 12px;
  gap: 8px;
}
.gap-marker {
  text-align: center;
  font-size: 11px;
  color: var(--fg-3);
  padding: 4px 8px;
  border: 1px dashed var(--bd-1);
  border-radius: 6px;
}
.panel-layout {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 100%;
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
  min-width: 0;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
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
`;

export const SHARED_STYLES = `${BASE_CARD_STYLES}\n${PANEL_EXTRA_STYLES}`;
