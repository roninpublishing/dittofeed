import { getBroadcastMessageTemplateId } from "isomorphic-lib/src/broadcasts";
import {
  BroadcastResource,
  BroadcastResourceV2,
} from "isomorphic-lib/src/types";

export interface StartFromOption {
  id: string | null;
  label: string;
}

export const BLANK_START_FROM: StartFromOption = { id: null, label: "Blank" };

type Row = BroadcastResource | BroadcastResourceV2;

export function buildStartFromOptions(rows: readonly Row[]): StartFromOption[] {
  const previous = rows
    .filter(
      (row): row is BroadcastResourceV2 =>
        row.version === "V2" && !row.archived,
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((row) => ({ id: row.id, label: row.name }));
  return [BLANK_START_FROM, ...previous];
}

export function filterStartFromOptions(
  options: readonly StartFromOption[],
  query: string,
): StartFromOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...options];
  }
  return options.filter(
    (option) =>
      option.id === null || option.label.toLowerCase().includes(needle),
  );
}

export function sharedTemplateName({
  broadcast,
  workspaceId,
  templateName,
}: {
  broadcast: Pick<BroadcastResourceV2, "id" | "status" | "messageTemplateId">;
  workspaceId: string;
  templateName?: string;
}): string | null {
  if (broadcast.status !== "Draft" || !broadcast.messageTemplateId) {
    return null;
  }
  const inlineId = getBroadcastMessageTemplateId({
    workspaceId,
    broadcastId: broadcast.id,
  });
  if (broadcast.messageTemplateId === inlineId) {
    return null;
  }
  return templateName ?? "template";
}
