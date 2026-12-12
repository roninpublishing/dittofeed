import { BroadcastV2Config } from "isomorphic-lib/src/types";

export function scheduleCopyNoteText(copiedFrom: string): string {
  return `Schedule copied from ${copiedFrom}, check the date`;
}

export function visibleScheduleCopyNote({
  config,
  scheduledAt,
  status,
}: {
  config: BroadcastV2Config | undefined;
  scheduledAt: string | null | undefined;
  status: string | undefined;
}): string | null {
  const copiedFrom = config?.scheduleCopiedFrom;
  if (!copiedFrom || !scheduledAt || status !== "Draft") {
    return null;
  }
  return scheduleCopyNoteText(copiedFrom);
}

export function withoutScheduleCopyNote(
  config: BroadcastV2Config,
): BroadcastV2Config {
  const { scheduleCopiedFrom: _dismissed, ...rest } = config;
  return rest;
}
