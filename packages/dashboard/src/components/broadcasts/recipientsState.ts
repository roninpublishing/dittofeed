import { deepEquals } from "isomorphic-lib/src/equality";
import {
  BroadcastV2Config,
  SegmentDefinition,
  SegmentNodeType,
  SegmentOperatorType,
} from "isomorphic-lib/src/types";

import {
  createLastClickedSegmentNode,
  createLastOpenedSegmentNode,
} from "../../lib/segments";

export const DEFAULT_ENGAGED_DAYS = 90;
export const MAX_ENGAGED_DAYS = 3650;

const SECONDS_PER_DAY = 24 * 60 * 60;

export function normalizeEngagedDays(value: unknown): number | null {
  const days = typeof value === "string" ? Number(value) : value;
  if (
    typeof days !== "number" ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > MAX_ENGAGED_DAYS
  ) {
    return null;
  }
  return days;
}

export function engagedSegmentName(days: number): string {
  return `Engaged in the last ${days} ${days === 1 ? "day" : "days"}`;
}

export function buildEngagedSegmentDefinition(days: number): SegmentDefinition {
  const operator = {
    type: SegmentOperatorType.Within,
    windowSeconds: days * SECONDS_PER_DAY,
  } as const;
  const opened = createLastOpenedSegmentNode("2");
  const clicked = createLastClickedSegmentNode("3");
  return {
    entryNode: {
      type: SegmentNodeType.Or,
      id: "1",
      children: [opened.id, clicked.id],
    },
    nodes: [
      {
        ...opened,
        hasProperties: opened.hasProperties?.map((property) => ({
          ...property,
          operator,
        })),
      },
      {
        ...clicked,
        hasProperties: clicked.hasProperties?.map((property) => ({
          ...property,
          operator,
        })),
      },
    ],
  };
}

export interface ExistingSegmentSummary {
  id: string;
  name: string;
  definition: SegmentDefinition;
}

export type EngagedSegmentPlan =
  | { type: "reuse"; id: string; name: string }
  | { type: "create"; name: string; definition: SegmentDefinition };

export function planEngagedSegment({
  days,
  segments,
}: {
  days: number;
  segments: ExistingSegmentSummary[];
}): EngagedSegmentPlan {
  const definition = buildEngagedSegmentDefinition(days);
  const baseName = engagedSegmentName(days);
  const names = new Set(segments.map((segment) => segment.name));
  const sameName = segments.find((segment) => segment.name === baseName);
  if (sameName && deepEquals(sameName.definition, definition)) {
    return { type: "reuse", id: sameName.id, name: sameName.name };
  }
  let name = baseName;
  for (let suffix = 2; names.has(name); suffix += 1) {
    name = `${baseName} (${suffix})`;
  }
  return { type: "create", name, definition };
}

export interface RecipientsSummaryInput {
  subscriptionGroupName?: string;
  segment?: { name?: string; custom?: boolean };
  excludedSubscriptionGroupNames: string[];
  excludedSegmentNames: string[];
}

export function summarizeRecipients({
  subscriptionGroupName,
  segment,
  excludedSubscriptionGroupNames,
  excludedSegmentNames,
}: RecipientsSummaryInput): string {
  const parts: string[] = [subscriptionGroupName ?? "No subscription group"];
  if (segment) {
    parts.push(
      segment.custom
        ? "in a custom segment"
        : `in segment ${segment.name ?? "Unknown"}`,
    );
  }
  const excluded = [...excludedSubscriptionGroupNames, ...excludedSegmentNames];
  if (excluded.length > 0) {
    parts.push(`excluding ${excluded.join(", ")}`);
  }
  return parts.join(", ");
}

export function configWithoutConflictingExclusions({
  config,
  subscriptionGroupId,
  segmentId,
}: {
  config: BroadcastV2Config;
  subscriptionGroupId?: string | null;
  segmentId?: string | null;
}): BroadcastV2Config | undefined {
  const groups = config.excludeSubscriptionGroupIds ?? [];
  const segments = config.excludeSegmentIds ?? [];
  const keptGroups = groups.filter((id) => id !== subscriptionGroupId);
  const keptSegments = segments.filter((id) => id !== segmentId);
  if (
    keptGroups.length === groups.length &&
    keptSegments.length === segments.length
  ) {
    return undefined;
  }
  return {
    ...config,
    excludeSubscriptionGroupIds: keptGroups,
    excludeSegmentIds: keptSegments,
  };
}
