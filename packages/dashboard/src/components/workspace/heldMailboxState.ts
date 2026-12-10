import {
  HELD_MAILBOX_DEFAULT_HOURS,
  HELD_MAILBOX_MAX_HOURS,
  HELD_MAILBOX_MIN_HOURS,
  HeldMailboxMode,
} from "isomorphic-lib/src/publications";
import { RoleEnum } from "isomorphic-lib/src/types";

import { RecordValue } from "../publications/settingsShared";

export const heldModeLabels: Record<HeldMailboxMode, string> = {
  off: "Off",
  suppress: "Auto-suppress",
  release: "Auto-release (not unsubscribes or complaints)",
};

const statusLabels: Record<string, string> = {
  failed: "Failed",
  unmatched: "Unmatched",
  retrying: "Retrying",
  pending: "Pending",
};

const reasonLabels: Record<string, string> = {
  unsubscribe: "Unsubscribe",
  group_unsubscribe: "Group unsubscribe",
  complaint: "Spam complaint",
  invalid_mailbox: "Invalid address",
};

export function heldStatusLabel(status: unknown): string {
  return typeof status === "string"
    ? statusLabels[status] ?? status
    : "Unknown";
}

export function heldReasonLabel(reason: unknown): string {
  return typeof reason === "string"
    ? reasonLabels[reason] ?? reason
    : "Unknown";
}

// automatic release allowlist
const autoReleaseReasons: unknown[] = ["invalid_mailbox"];

export function heldWaitsForManualAction(
  mode: unknown,
  reason: unknown,
): boolean {
  return mode === "release" && !autoReleaseReasons.includes(reason);
}

export function canManageHeldMailboxes(
  authMode: string,
  roles: { workspaceId: string; role: string }[],
  workspaceId: string,
): boolean {
  const membership = roles.find((entry) => entry.workspaceId === workspaceId);
  if (!membership) return authMode !== "google";
  return (
    membership.role === RoleEnum.Admin ||
    membership.role === RoleEnum.WorkspaceManager
  );
}

export function parseHeldHours(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const hours = Number(trimmed);
  return hours >= HELD_MAILBOX_MIN_HOURS && hours <= HELD_MAILBOX_MAX_HOURS
    ? hours
    : null;
}

export function isHeldMode(value: unknown): value is HeldMailboxMode {
  return value === "off" || value === "suppress" || value === "release";
}

function pickMode(...values: unknown[]): HeldMailboxMode {
  return values.find(isHeldMode) ?? "off";
}

function pickHours(...values: unknown[]): number {
  return (
    values.find((value): value is number => typeof value === "number") ??
    HELD_MAILBOX_DEFAULT_HOURS
  );
}

export function heldSettingSummary(
  defaults: RecordValue,
  override?: RecordValue,
): { mode: HeldMailboxMode; afterHours: number } {
  return {
    mode: pickMode(override?.mode, defaults.mode),
    afterHours: pickHours(override?.afterHours, defaults.afterHours),
  };
}
