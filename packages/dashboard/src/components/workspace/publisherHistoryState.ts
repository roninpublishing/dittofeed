import { RecordValue, text } from "../publications/settingsShared";

const actionLabels: Record<string, string> = {
  "held_mailbox.release": "Released held mailbox",
  "held_mailbox.suppress": "Suppressed held mailbox",
  "held_mailbox.auto_release": "Automatically released held mailbox",
  "held_mailbox.auto_suppress": "Automatically suppressed held mailbox",
  "held_mailbox.settings": "Changed held mailbox handling",
};

const targetLabels: Record<string, string> = {
  held_mailbox_receipt: "Held mailbox receipt",
  publisher_held_mailbox_settings: "Workspace default",
  newsletter_held_mailbox_settings: "Newsletter",
};

const shortId = (id: string) => id.slice(0, 8);

export function historyActionLabel(action: unknown): string {
  return typeof action === "string"
    ? actionLabels[action] ?? action
    : "Unknown";
}

export function historyActorLabel(actor: unknown): string {
  if (typeof actor !== "string") return "Unknown";
  if (actor === "automatic") return "Automatic";
  if (actor.startsWith("member:")) return `Member ${shortId(actor.slice(7))}`;
  if (actor.startsWith("api-key:")) return `API key ${shortId(actor.slice(8))}`;
  return actor;
}

export function historyTargetLabel(item: RecordValue): string {
  const type = typeof item.targetType === "string" ? item.targetType : "";
  const label = targetLabels[type] ?? (type || "Unknown");
  const id = typeof item.targetId === "string" ? item.targetId : "";
  if (type === "publisher_held_mailbox_settings" || !id) return label;
  return `${label} ${shortId(id)}`;
}

export function historyValues(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value !== "object" || Array.isArray(value)) return text(value);
  const entries = Object.entries(value);
  if (!entries.length) return "None";
  return entries
    .map(
      ([key, entry]) => `${key}: ${entry === null ? "inherit" : text(entry)}`,
    )
    .join(", ");
}
