import type { SessionKey } from "@pretty-aui/session/composer";
import type { SessionStore } from "@pretty-aui/session/store";
import { isComposingKeyEvent } from "@pretty-aui/core/dom";
import { formatSettledOutcome } from "./interaction-outcome.js";
import {
  REDACTED_SECRET_PLACEHOLDER,
  buildRecommendedUserInputDraft,
  createElicitationFormModel,
  getInteractionRemainingMs,
  parseRecommendedLabel,
  prepareUserInputSubmission,
  type ElicitationFieldValue,
  type InteractionResolution,
  type PendingInteraction,
  type SettledInteractionItem,
} from "@pretty-aui/session/interaction";
import { createMarkdownDomView } from "./code-block.js";

export interface InteractionCardLabels {
  readonly settledOutcome?: (record: SettledInteractionItem) => string;
  readonly allow?: string;
  readonly rememberForSession?: string;
  readonly deny?: string;
  readonly cancel?: string;
  readonly submit?: string;
  readonly decline?: string;
  readonly openUrl?: string;
  readonly inspectDetails?: string;
  readonly approvePlan?: string;
  readonly requestPlanChanges?: string;
  readonly rejectPlan?: string;
  readonly planFeedbackPlaceholder?: string;
  readonly previousQuestion?: string;
  readonly nextQuestion?: string;
  readonly recommended?: string;
  readonly takeTime?: string;
  readonly timerPaused?: string;
  readonly regionAriaLabel?: string;
  readonly selectPlaceholder?: string;
  readonly required?: string;
  readonly invalid?: string;
  readonly submitting?: string;
}

export interface CreateInteractionCardOptions {
  readonly doc?: Document;
  readonly interaction: PendingInteraction;
  readonly locations?: readonly string[];
  readonly detailsPreview?: string;
  readonly labels?: InteractionCardLabels;
  readonly onResolve: (resolution: InteractionResolution) => void;
  readonly onRemember?: () => void;
  readonly onCancelUserInput?: () => void;
  readonly onPauseTimer?: () => void;
  readonly onResumeTimer?: () => void;
  readonly onHoldTimer?: () => void;
}

const docIds = /* @__PURE__ */ new WeakMap<Document, number>();
function nextId(doc: Document, p: string): string {
  const n = (docIds.get(doc) ?? 0) + 1;
  docIds.set(doc, n);
  return `${p}-${n}`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  txt?: string,
): HTMLElementTagNameMap[K] {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (txt !== undefined) n.textContent = txt;
  return n;
}

type BtnVariant = "default" | "primary" | "danger" | "ghost";

export interface MountedInteractionCard {
  readonly element: HTMLElement;
  update(interaction: PendingInteraction): void;
  destroy(): void;
}

export function createSessionInteractionCard(
  options: Pick<CreateInteractionCardOptions, "doc" | "interaction" | "labels">,
  store: Pick<
    SessionStore,
    | "pauseInteractionTimer"
    | "resumeInteractionTimer"
    | "holdInteractionTimer"
    | "respondInteraction"
  >,
  sessionKey: SessionKey,
  expectedTurnId = options.interaction.turnId,
): MountedInteractionCard {
  const { id: interactionId, registrationId } = options.interaction;
  return createInteractionCard({
    ...options,
    onPauseTimer: () =>
      store.pauseInteractionTimer(
        sessionKey,
        interactionId,
        undefined,
        registrationId,
      ),
    onResumeTimer: () =>
      store.resumeInteractionTimer(
        sessionKey,
        interactionId,
        undefined,
        registrationId,
      ),
    onHoldTimer: () =>
      store.holdInteractionTimer(sessionKey, interactionId, registrationId),
    onResolve: (resolution) => {
      try {
        store.respondInteraction({
          sessionKey,
          interactionId,
          resolution,
          ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
          ...(registrationId !== undefined
            ? { expectedRegistrationId: registrationId }
            : {}),
        });
      } catch (err) {
        if (!(
          err &&
          typeof err === "object" &&
          "code" in err &&
          err.code === "STALE_INTERACTION"
        ))
          throw err;
      }
    },
  });
}

export function createInteractionCard(
  options: CreateInteractionCardOptions,
): MountedInteractionCard {
  const doc = options.doc ?? document;
  const { interaction, labels, onResolve } = options;
  const buttons: HTMLButtonElement[] = [];
  const formControls: (
    | HTMLInputElement
    | HTMLSelectElement
    | HTMLTextAreaElement
    | HTMLButtonElement
  )[] = [];
  const wipeHooks: (() => void)[] = [];
  let locked = Boolean(interaction.submitting);
  let destroyed = false;
  let pagerSync: (() => void) | undefined;

  const trackControl = <
    T extends
      | HTMLInputElement
      | HTMLSelectElement
      | HTMLTextAreaElement
      | HTMLButtonElement,
  >(
    control: T,
  ): T => {
    formControls.push(control);
    if (locked) control.disabled = true;
    return control;
  };

  const createButton = (
    v: BtnVariant,
    txt: string,
    fn: () => void,
    track = true,
  ) => {
    const b = el(
      doc,
      "button",
      v === "primary"
        ? "aui-btn aui-btn--primary"
        : v === "danger"
          ? "aui-btn aui-btn--danger"
          : v === "ghost"
            ? "aui-btn aui-btn--ghost"
            : "aui-btn",
      txt,
    );
    b.type = "button";
    b.addEventListener("click", () => {
      if (destroyed) return;
      if (!track || !locked) fn();
    });
    if (track) {
      buttons.push(b);
      if (locked) b.disabled = true;
    }
    return b;
  };

  const card = el(doc, "section", "aui-interaction");
  card.dataset["interactionId"] = interaction.id;
  card.dataset["interactionType"] = interaction.type;
  card.setAttribute("role", "region");
  card.tabIndex = -1;

  const header = el(doc, "div", "aui-interaction__header");
  const titleEl = el(
    doc,
    "h3",
    "aui-interaction__title",
    interaction.type === "elicitation"
      ? interaction.message
      : interaction.title,
  );
  if (labels?.regionAriaLabel)
    card.setAttribute("aria-label", labels.regionAriaLabel);
  else {
    titleEl.id = nextId(doc, "aui-int");
    card.setAttribute("aria-labelledby", titleEl.id);
  }
  header.append(titleEl);

  let current = interaction;
  let refreshTimer: (() => void) | undefined;
  let destroyPreview: (() => void) | undefined;
  let stopTimer: (() => void) | undefined;
  if (
    interaction.deadlineAtMs !== undefined ||
    interaction.pausedRemainingMs !== undefined ||
    interaction.holdIndefinitely
  ) {
    const box = el(doc, "div", "aui-interaction__timer");
    const badge = el(doc, "span", "aui-badge");
    box.append(badge);
    let holdButton: HTMLButtonElement | undefined;
    if (options.onHoldTimer) {
      const takeTimeButton = createButton(
        "ghost",
        labels?.takeTime ?? "Take time",
        () => {
          if (destroyed) return;
          options.onHoldTimer?.();
          takeTimeButton.hidden = true;
          badge.textContent = labels?.timerPaused ?? "Paused";
        },
        false,
      );
      holdButton = takeTimeButton;
      box.append(takeTimeButton);
    }
    header.append(box);
    const tick = () => {
      if (destroyed) return;
      if (holdButton) holdButton.hidden = Boolean(current.holdIndefinitely);
      const remainingMs = getInteractionRemainingMs(current);
      const next =
        remainingMs === null
          ? (labels?.timerPaused ?? "Paused")
          : current.pausedRemainingMs !== undefined
            ? `${Math.ceil(remainingMs / 1000)}s (${labels?.timerPaused ?? "paused"})`
            : `${Math.ceil(remainingMs / 1000)}s`;
      if (badge.textContent !== next) badge.textContent = next;
    };
    refreshTimer = tick;
    tick();
    const win = doc.defaultView ?? globalThis;
    const onInterval = () => {
      if (!destroyed && !doc.hidden) tick();
    };
    const onVisibility = () => {
      if (!destroyed && !doc.hidden) tick();
    };
    const intervalId = win.setInterval(onInterval, 500);
    doc.addEventListener("visibilitychange", onVisibility);
    const pause = () => {
      if (!destroyed) options.onPauseTimer?.();
    };
    const resume = (ev: FocusEvent) => {
      if (destroyed) return;
      if (!(
        ev.relatedTarget instanceof Node && card.contains(ev.relatedTarget)
      ))
        options.onResumeTimer?.();
    };
    if (options.onPauseTimer || options.onResumeTimer) {
      card.addEventListener("focusin", pause);
      card.addEventListener("focusout", resume);
    }
    stopTimer = () => {
      card.removeEventListener("focusin", pause);
      card.removeEventListener("focusout", resume);
      doc.removeEventListener("visibilitychange", onVisibility);
      win.clearInterval(intervalId);
    };
  }
  card.append(header);

  const locations =
    options.locations ??
    (interaction.type === "permission" ? interaction.locations : undefined);
  if (locations?.length)
    card.append(el(doc, "code", "aui-interaction__desc", locations.join(", ")));
  if (options.detailsPreview) {
    const details = el(doc, "details", "aui-interaction__details");
    details.append(
      el(
        doc,
        "summary",
        undefined,
        labels?.inspectDetails ?? "Inspect request details",
      ),
      el(doc, "pre", undefined, options.detailsPreview),
    );
    card.append(details);
  }

  const submitErrorEl = el(
    doc,
    "div",
    "aui-banner aui-interaction__submit-error",
  );
  submitErrorEl.dataset["tone"] = "error";
  submitErrorEl.setAttribute("role", "alert");
  submitErrorEl.hidden = !interaction.submitError;
  if (interaction.submitError) {
    submitErrorEl.textContent = interaction.submitError;
  }

  const actions = el(doc, "div", "aui-interaction__actions");
  const setLocked = (nextLocked: boolean) => {
    locked = nextLocked;
    if (nextLocked) {
      card.setAttribute("aria-busy", "true");
    } else {
      card.removeAttribute("aria-busy");
    }
    for (const b of buttons) b.disabled = nextLocked;
    for (const c of formControls) c.disabled = nextLocked;
    if (!nextLocked) pagerSync?.();
  };
  const lock = () => {
    setLocked(true);
  };
  const settle = (res: InteractionResolution) => {
    if (!destroyed && !locked) {
      submitErrorEl.hidden = true;
      lock();
      onResolve(res);
    }
  };
  const finishCard = () => {
    if (interaction.submitting) {
      card.setAttribute("aria-busy", "true");
    }
    card.append(submitErrorEl, actions);
    return {
      element: card,
      update(next: PendingInteraction) {
        if (destroyed) return;
        current = next;
        const title = next.type === "elicitation" ? next.message : next.title;
        if (titleEl.textContent !== title) titleEl.textContent = title;
        const isSubmitting = Boolean(next.submitting);
        if (isSubmitting !== locked) {
          setLocked(isSubmitting);
        }
        if (next.submitError && !isSubmitting) {
          submitErrorEl.textContent = next.submitError;
          submitErrorEl.hidden = false;
        } else {
          submitErrorEl.hidden = true;
          submitErrorEl.textContent = "";
        }
        refreshTimer?.();
      },
      destroy() {
        if (!destroyed) {
          destroyed = true;
          locked = true;
          stopTimer?.();
          destroyPreview?.();
          for (const wipe of wipeHooks) wipe();
          for (const c of formControls) {
            c.disabled = true;
            if ("value" in c && c.tagName !== "BUTTON") {
              c.value = "";
            }
            if ("checked" in c) {
              (c as HTMLInputElement).checked = false;
            }
          }
          for (const b of buttons) b.disabled = true;
        }
        card.remove();
      },
    };
  };

  if (interaction.type === "plan_review") {
    if (interaction.summary)
      card.append(el(doc, "p", "aui-interaction__desc", interaction.summary));
    const prev = el(doc, "div", "aui-interaction__plan-preview");
    const preview = createMarkdownDomView({ container: prev });
    destroyPreview = () => preview.destroy();
    preview.updateText(interaction.planMarkdown, true, 1);
    const feedbackInput = trackControl(el(doc, "textarea", "aui-input"));
    feedbackInput.rows = 2;
    feedbackInput.placeholder =
      labels?.planFeedbackPlaceholder ?? "Optional revision notes…";
    feedbackInput.setAttribute(
      "aria-label",
      labels?.planFeedbackPlaceholder ?? "Revision notes",
    );
    card.append(prev, feedbackInput);
    actions.append(
      createButton("primary", labels?.approvePlan ?? "Approve plan", () => {
        const note = feedbackInput.value.trim();
        settle({
          type: "plan_review",
          decision: {
            action: "approve",
            ...(note ? { feedback: note } : {}),
          },
        });
      }),
      createButton(
        "default",
        labels?.requestPlanChanges ?? "Request changes",
        () =>
          settle({
            type: "plan_review",
            decision: {
              action: "revise",
              feedback: feedbackInput.value.trim() || "Please revise the plan.",
            },
          }),
      ),
      createButton("danger", labels?.rejectPlan ?? "Cancel", () =>
        settle({ type: "plan_review", decision: { action: "cancel" } }),
      ),
    );
    return finishCard();
  }

  if (interaction.type === "permission") {
    if (interaction.description)
      card.append(
        el(doc, "p", "aui-interaction__desc", interaction.description),
      );
    if (interaction.options.length) {
      for (const opt of interaction.options) {
        actions.append(
          createButton("default", opt.name, () =>
            settle({
              type: "permission",
              decision: { outcome: "selected", optionId: opt.id },
            }),
          ),
        );
      }
    } else if (!interaction.requiresExplicitSelection) {
      actions.append(
        createButton("default", labels?.allow ?? "Allow", () =>
          settle({ type: "permission", decision: { outcome: "approved" } }),
        ),
      );
      if (options.onRemember) {
        actions.append(
          createButton(
            "default",
            labels?.rememberForSession ?? "Remember for session",
            () => {
              if (destroyed || locked) return;
              lock();
              options.onRemember?.();
            },
          ),
        );
      }
      actions.append(
        createButton("default", labels?.deny ?? "Deny", () =>
          settle({ type: "permission", decision: { outcome: "denied" } }),
        ),
      );
    }
    actions.append(
      createButton("default", labels?.cancel ?? "Cancel", () =>
        settle({ type: "permission", decision: { outcome: "cancelled" } }),
      ),
    );
    const onPermissionKeydown = (ev: KeyboardEvent) => {
      if (
        destroyed ||
        locked ||
        ev.key !== "Escape" ||
        ev.defaultPrevented ||
        isComposingKeyEvent(ev)
      ) {
        return;
      }
      const target = ev.target as Element | null;
      const nested = target?.closest?.(
        'dialog[open], [popover], [role="menu"], [role="listbox"]',
      );
      if (nested && card.contains(nested)) return;
      ev.preventDefault();
      ev.stopPropagation();
      settle({ type: "permission", decision: { outcome: "cancelled" } });
    };
    card.addEventListener("keydown", onPermissionKeydown);
    wipeHooks.push(() =>
      card.removeEventListener("keydown", onPermissionKeydown),
    );
    return finishCard();
  }

  if (interaction.type === "user_input") {
    const answers: Record<string, ElicitationFieldValue> =
      buildRecommendedUserInputDraft(interaction.questions);
    const questionValidators: Array<{
      readonly pageIdx: number;
      readonly isAnswered: () => boolean;
      readonly showError: () => void;
      readonly clearError: () => void;
      readonly focusControl: () => void;
    }> = [];
    wipeHooks.push(() => {
      for (const k of Object.keys(answers)) delete answers[k];
    });
    const pages: HTMLElement[] = [];
    const total = interaction.questions.length;
    let pageIndex = 0;
    let cnt: HTMLSpanElement | undefined;
    let pBtn: HTMLButtonElement | undefined;
    let nBtn: HTMLButtonElement | undefined;

    const show = (index: number) => {
      pageIndex = Math.max(0, Math.min(total - 1, index));
      pages.forEach((p, i) => {
        p.hidden = i !== pageIndex;
      });
      if (cnt) cnt.textContent = `${pageIndex + 1} / ${total}`;
      if (pBtn) pBtn.disabled = locked || pageIndex === 0;
      if (nBtn) nBtn.disabled = locked || pageIndex >= total - 1;
    };
    pagerSync = () => show(pageIndex);

    if (total > 1) {
      const pager = el(doc, "div", "aui-interaction__pager");
      cnt = el(doc, "span");
      const nav = el(doc, "div", "aui-session__controls");
      pBtn = trackControl(
        createButton(
          "ghost",
          labels?.previousQuestion ?? "Previous",
          () => show(pageIndex - 1),
          false,
        ),
      );
      nBtn = trackControl(
        createButton(
          "ghost",
          labels?.nextQuestion ?? "Next",
          () => show(pageIndex + 1),
          false,
        ),
      );
      nav.append(pBtn, nBtn);
      pager.append(cnt, nav);
      card.append(pager);
    }

    const createTextInput = (
      secret: boolean | undefined,
      ph: string | undefined,
    ) => {
      const input = trackControl(el(doc, "input", "aui-input"));
      input.type = secret ? "password" : "text";
      if (secret) input.autocomplete = "off";
      if (ph) input.placeholder = ph;
      return input;
    };

    for (let qIdx = 0; qIdx < interaction.questions.length; qIdx += 1) {
      const q = interaction.questions[qIdx]!;
      const pageEl = el(doc, "div", "aui-interaction__field");
      pageEl.dataset["questionId"] = q.id;
      const errEl = el(doc, "div", "aui-interaction__error");
      errEl.id = nextId(doc, "aui-err");
      errEl.setAttribute("role", "alert");
      errEl.hidden = true;

      if (q.options?.length) {
        pageEl.append(
          el(doc, "div", "aui-interaction__question-label", q.question),
        );
        const list = el(doc, "div", "aui-interaction__options");
        const multi = Boolean(q.multiSelect);
        list.setAttribute("role", "group");
        list.setAttribute("aria-label", q.question);

        const parsed = q.options.map((o) => ({
          raw: o.label,
          desc: o.description,
          ...parseRecommendedLabel(o.label),
        }));
        const sel = new Set<number>();
        if (!q.isSecret) {
          if (multi) {
            parsed.forEach((o, idx) => {
              if (o.isRecommended) sel.add(idx);
            });
          } else {
            const recIdx = parsed.findIndex((o) => o.isRecommended);
            if (recIdx >= 0) sel.add(recIdx);
          }
        }
        wipeHooks.push(() => sel.clear());

        const optBtns: HTMLButtonElement[] = [];
        let otherInput: HTMLInputElement | undefined;
        const clearQuestionError = () => {
          list.removeAttribute("aria-invalid");
          list.removeAttribute("aria-describedby");
          otherInput?.removeAttribute("aria-invalid");
          otherInput?.removeAttribute("aria-describedby");
          errEl.hidden = true;
          errEl.textContent = "";
        };

        const sync = () => {
          const otherRaw = otherInput?.value ?? "";
          const hasOther = otherRaw.trim().length > 0;
          if (multi) {
            const selectedValues = [...sel].map(
              (idx) => parsed[idx]!.submitValue,
            );
            const merged = hasOther
              ? [...selectedValues, otherRaw]
              : selectedValues;
            if (merged.length > 0) {
              answers[q.id] = merged;
            } else {
              delete answers[q.id];
            }
            optBtns.forEach((b, idx) => {
              const on = String(sel.has(idx));
              b.dataset["selected"] = on;
              b.setAttribute("aria-checked", on);
            });
          } else {
            if (hasOther) {
              answers[q.id] = otherRaw;
            } else {
              const firstIdx = [...sel][0];
              if (firstIdx !== undefined) {
                answers[q.id] = parsed[firstIdx]!.submitValue;
              } else {
                delete answers[q.id];
              }
            }
            optBtns.forEach((b, idx) => {
              const on = String(!hasOther && sel.has(idx));
              b.dataset["selected"] = on;
              b.setAttribute("aria-pressed", on);
            });
          }
        };

        parsed.forEach((opt, idx) => {
          const b = trackControl(el(doc, "button", "aui-interaction__option"));
          b.type = "button";
          if (multi) b.setAttribute("role", "checkbox");
          b.dataset["optionValue"] = opt.submitValue;
          const wrap = el(doc, "span");
          wrap.append(el(doc, "span", undefined, opt.displayLabel));
          if (opt.desc)
            wrap.append(
              el(doc, "span", "aui-interaction__option-desc", opt.desc),
            );
          b.append(wrap);
          if (opt.isRecommended) {
            const recommendedBadge = el(
              doc,
              "span",
              "aui-badge",
              labels?.recommended ?? "Recommended",
            );
            recommendedBadge.dataset["status"] = "running";
            b.append(recommendedBadge);
          }
          b.addEventListener("click", () => {
            if (destroyed || locked) return;
            if (multi) {
              if (sel.has(idx)) sel.delete(idx);
              else sel.add(idx);
            } else {
              sel.clear();
              sel.add(idx);
              if (otherInput && otherInput.value) {
                otherInput.value = "";
              }
            }
            clearQuestionError();
            sync();
          });
          optBtns.push(b);
          list.append(b);
        });
        pageEl.append(list);

        if (q.isOther) {
          const input = createTextInput(q.isSecret, q.placeholder ?? "Other…");
          input.setAttribute("aria-label", `${q.question} (other)`);
          otherInput = input;
          input.addEventListener("input", () => {
            if (destroyed) return;
            clearQuestionError();
            sync();
          });
          pageEl.append(input);
        }
        sync();
        pageEl.append(errEl);

        questionValidators.push({
          pageIdx: qIdx,
          isAnswered: () => {
            const val = Object.hasOwn(answers, q.id)
              ? answers[q.id]
              : undefined;
            if (multi) return Array.isArray(val) && val.length > 0;
            return typeof val === "string" && val.trim().length > 0;
          },
          showError: () => {
            list.setAttribute("aria-invalid", "true");
            list.setAttribute("aria-describedby", errEl.id);
            errEl.hidden = false;
            errEl.textContent = labels?.required ?? "Required";
          },
          clearError: clearQuestionError,
          focusControl: () => {
            (optBtns[0] ?? otherInput)?.focus();
          },
        });
      } else {
        const wrap = el(doc, "label", "aui-interaction__field");
        const input = createTextInput(q.isSecret, q.placeholder);
        const clearTextError = () => {
          input.removeAttribute("aria-invalid");
          input.removeAttribute("aria-describedby");
          errEl.hidden = true;
          errEl.textContent = "";
        };
        input.addEventListener("input", () => {
          if (destroyed) return;
          if (input.value.length > 0) {
            answers[q.id] = input.value;
          } else {
            delete answers[q.id];
          }
          clearTextError();
        });
        wrap.append(
          el(doc, "span", "aui-interaction__question-label", q.question),
          input,
        );
        pageEl.append(wrap, errEl);

        questionValidators.push({
          pageIdx: qIdx,
          isAnswered: () => {
            const val = Object.hasOwn(answers, q.id)
              ? answers[q.id]
              : undefined;
            return typeof val === "string" && val.trim().length > 0;
          },
          showError: () => {
            input.setAttribute("aria-invalid", "true");
            input.setAttribute("aria-describedby", errEl.id);
            errEl.hidden = false;
            errEl.textContent = labels?.required ?? "Required";
          },
          clearError: clearTextError,
          focusControl: () => input.focus(),
        });
      }
      pages.push(pageEl);
      card.append(pageEl);
    }
    if (total > 1) show(0);

    actions.append(
      createButton("primary", labels?.submit ?? "Submit", () => {
        let firstMissing: (typeof questionValidators)[number] | undefined;
        for (const v of questionValidators) {
          if (!v.isAnswered()) {
            v.showError();
            firstMissing ??= v;
          } else {
            v.clearError();
          }
        }
        if (firstMissing) {
          if (total > 1 && pageIndex !== firstMissing.pageIdx) {
            show(firstMissing.pageIdx);
          }
          firstMissing.focusControl();
          return;
        }
        settle({
          type: "user_input",
          answers: prepareUserInputSubmission(interaction.questions, answers),
        });
      }),
    );
    if (options.onCancelUserInput) {
      actions.append(
        createButton("default", labels?.cancel ?? "Cancel", () => {
          if (destroyed || locked) return;
          lock();
          options.onCancelUserInput?.();
        }),
      );
    }
    return finishCard();
  }

  if (interaction.mode === "url" && interaction.url) {
    const a = el(
      doc,
      "a",
      "aui-btn aui-btn--primary",
      labels?.openUrl ?? "Continue in browser",
    );
    a.href = interaction.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    actions.append(a);
  } else {
    const model = createElicitationFormModel(interaction.requestedSchema);
    wipeHooks.push(() => {
      for (const f of model.fields) {
        model.setValue(
          f.id,
          f.type === "string_array" ? [] : f.type === "boolean" ? false : "",
        );
      }
    });
    const fieldControls = new Map<string, { t: HTMLElement; e: HTMLElement }>();
    const clearError = (id: string) => {
      const c = fieldControls.get(id);
      if (c) {
        c.t.removeAttribute("aria-invalid");
        c.t.removeAttribute("aria-describedby");
        c.e.hidden = true;
        c.e.textContent = "";
      }
    };

    for (const f of model.fields) {
      const isEnumArray =
        f.type === "string_array" && Boolean(f.enumValues?.length);
      const wrap = el(
        doc,
        isEnumArray ? "div" : "label",
        "aui-interaction__field",
      );
      wrap.append(
        el(
          doc,
          "div",
          "aui-interaction__question-label",
          f.required ? `${f.title} *` : f.title,
        ),
      );
      const err = el(doc, "div", "aui-interaction__error");
      err.id = nextId(doc, "aui-err");
      err.hidden = true;
      let target: HTMLElement;
      let host: HTMLElement;

      if (f.type === "boolean") {
        const cb = trackControl(el(doc, "input"));
        cb.type = "checkbox";
        cb.checked = Boolean(f.defaultValue);
        cb.addEventListener("change", () => {
          model.setValue(f.id, cb.checked);
          clearError(f.id);
        });
        target = host = cb;
      } else if (f.enumValues && f.type === "string") {
        const sel = trackControl(el(doc, "select", "aui-select"));
        const init =
          typeof f.defaultValue === "string" &&
          f.enumValues.includes(f.defaultValue)
            ? f.defaultValue
            : "";
        const mkOpt = (txt: string, val: string) => {
          const o = el(doc, "option", undefined, txt);
          o.value = val;
          o.selected = val === init;
          return o;
        };
        sel.append(
          mkOpt(labels?.selectPlaceholder ?? "Select an option...", ""),
          ...f.enumValues.map((v) => mkOpt(v, v)),
        );
        if (init) model.setValue(f.id, init);
        sel.addEventListener("change", () => {
          model.setValue(f.id, sel.value);
          clearError(f.id);
        });
        target = host = sel;
      } else if (isEnumArray && f.enumValues) {
        const grp = el(doc, "div", "aui-interaction__options");
        grp.setAttribute("role", "group");
        grp.setAttribute("aria-label", f.title);
        const initSet = new Set(
          Array.isArray(f.defaultValue) ? f.defaultValue : [],
        );
        const cbs: HTMLInputElement[] = [];
        const sync = () => {
          model.setValue(
            f.id,
            cbs.filter((c) => c.checked).map((c) => c.value),
          );
          clearError(f.id);
        };
        for (const v of f.enumValues) {
          const lbl = el(doc, "label");
          const cb = trackControl(el(doc, "input"));
          cb.type = "checkbox";
          cb.value = v;
          cb.checked = initSet.has(v);
          cb.addEventListener("change", sync);
          cbs.push(cb);
          lbl.append(cb, el(doc, "span", undefined, v));
          grp.append(lbl);
        }
        if (initSet.size) sync();
        host = grp;
        target = cbs[0] ?? grp;
      } else {
        const input = trackControl(el(doc, "input", "aui-input"));
        const isArr = f.type === "string_array";
        input.type = f.isSecret
          ? "password"
          : f.type === "number" || f.type === "integer"
            ? "number"
            : "text";
        if (f.isSecret) input.autocomplete = "off";
        if (isArr) {
          input.dataset["fieldType"] = "string_array";
          if (Array.isArray(f.defaultValue))
            input.value = f.defaultValue.join(", ");
        } else if (f.defaultValue !== undefined)
          input.value = String(f.defaultValue);
        input.addEventListener("input", () => {
          model.setValue(
            f.id,
            isArr
              ? input.value
                  .split(/[\n,]+/)
                  .map((s) => s.trim())
                  .filter(Boolean)
              : input.value,
          );
          clearError(f.id);
        });
        target = host = input;
      }
      wrap.append(host, err);
      fieldControls.set(f.id, { t: target, e: err });
      card.append(wrap);
    }

    actions.append(
      createButton("primary", labels?.submit ?? "Submit", () => {
        const v = model.validate();
        if (v.valid)
          return settle({
            type: "elicitation",
            decision: { action: "accept", content: v.content },
          });
        let first: HTMLElement | undefined;
        for (const [id, c] of fieldControls) {
          const miss = v.missingFields.includes(id);
          if (miss || v.invalidFields.includes(id)) {
            c.t.setAttribute("aria-invalid", "true");
            c.t.setAttribute("aria-describedby", c.e.id);
            c.e.hidden = false;
            c.e.textContent = miss
              ? (labels?.required ?? "Required")
              : (labels?.invalid ?? "Invalid value");
            first ??= c.t;
          } else clearError(id);
        }
        first?.focus();
      }),
    );
  }

  actions.append(
    createButton("default", labels?.decline ?? "Decline", () =>
      settle({ type: "elicitation", decision: { action: "decline" } }),
    ),
    createButton("default", labels?.cancel ?? "Cancel", () =>
      settle({ type: "elicitation", decision: { action: "cancel" } }),
    ),
  );
  return finishCard();
}

export function createSettledInteractionCard(options: {
  readonly doc?: Document;
  readonly record: SettledInteractionItem;
  readonly labels?: InteractionCardLabels;
}): HTMLElement {
  const doc = options.doc ?? document;
  const { record } = options;
  const box = el(doc, "div", "aui-settled-qa");
  const header = el(doc, "div", "aui-settled-qa__header");
  header.append(
    el(doc, "span", undefined, record.title),
    el(
      doc,
      "span",
      "aui-badge",
      (options.labels?.settledOutcome ?? formatSettledOutcome)(record),
    ),
  );
  box.append(header);
  for (const qa of record.questionAnswers ?? []) {
    const p = el(doc, "div", "aui-settled-qa__pair");
    p.append(
      el(doc, "span", "aui-settled-qa__q", qa.question),
      el(
        doc,
        "span",
        "aui-settled-qa__a",
        qa.redacted ? REDACTED_SECRET_PLACEHOLDER : (qa.displayValue ?? ""),
      ),
    );
    box.append(p);
  }
  if (record.feedback)
    box.append(el(doc, "div", "aui-settled-qa__a", record.feedback));
  return box;
}
