Edit maintained upstream sources rather than generated or vendored copies — identify ownership via generator manifests, lockfiles, or file headers first (for example, UI files managed via `pretty-aui.json` must be edited in upstream `pretty-aui` and resynced, not hand-patched locally).

---

Provide a detailed overview of the current key context, decisions, progress, and next steps.

---

Write a handoff document to `<path>`. Capture essential context, decisions, progress, and next steps.

---

Implement this plan. Perform targeted validation, including visual checks and live verification, except for tests that require a native `<platform>` environment.

---

Evidence over claims. Document resolved issues and any truly unavoidable trade-offs in `.local/audit/<MMDD>/`.

---

Prefer storing build artifacts prone to substantial growth in `~/lfs/<project>/` (or `F:/lfs/<project>/` on Windows), either directly or via symlinks (e.g., `<project>/target -> ~/lfs/<project>/target`). Consult the user if the designated storage directory does not exist.
