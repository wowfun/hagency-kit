import type {
  InteractionOutcome,
  SettledInteractionItem,
} from "@pretty-aui/session/interaction";

const outcomeLabels: Readonly<Record<InteractionOutcome | "expired", string>> =
  {
    selected: "Selected",
    allowed: "Allowed",
    allowed_for_session: "Allowed for session",
    denied: "Denied",
    cancelled: "Cancelled",
    answered: "Answered",
    skipped: "Skipped",
    approved_plan: "Approved plan",
    requested_changes: "Requested changes",
    submitted: "Submitted",
    declined: "Declined",
    expired: "Expired",
  };

export function formatSettledOutcome(record: SettledInteractionItem): string {
  if (record.selectedOption) return record.selectedOption.name;
  return outcomeLabels[record.outcome] ?? record.outcome;
}
