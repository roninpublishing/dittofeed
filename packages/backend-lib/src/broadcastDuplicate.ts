import { randomUUID } from "crypto";
import { zonedTimeToUtc } from "date-fns-tz";
import { and, eq } from "drizzle-orm";
import {
  getBroadcastMessageTemplateId,
  getBroadcastMessageTemplateName,
  getBroadcastSegmentId,
  getBroadcastSegmentName,
} from "isomorphic-lib/src/broadcasts";
import {
  DuplicateBroadcastError,
  DuplicateBroadcastErrorTypeEnum,
  DuplicateBroadcastResponse,
  SeparateBroadcastTemplateRequest,
  SeparateBroadcastTemplateResponse,
} from "isomorphic-lib/src/broadcastWorkflow";
import { err, ok, Result } from "neverthrow";

import { Db, db } from "./db";
import * as schema from "./db/schema";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const NAIVE_DATE = /^(\d{4})-(\d{2})-(\d{2})([\s\S]*)$/;

function addWholeWeeks(naive: string, weeks: number): string | null {
  const match = NAIVE_DATE.exec(naive);
  if (!match) {
    return null;
  }
  const [, year, month, day, rest] = match;
  const shifted = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day) + weeks * 7),
  );
  if (Number.isNaN(shifted.getTime())) {
    return null;
  }
  return `${shifted.toISOString().slice(0, 10)}${rest ?? ""}`;
}

function zonedInstant(naive: string, timezone: string): number | null {
  try {
    const instant = zonedTimeToUtc(naive, timezone).getTime();
    return Number.isNaN(instant) ? null : instant;
  } catch {
    return null;
  }
}

export function shiftScheduleToFuture({
  scheduledAt,
  timezone,
  now,
}: {
  scheduledAt: string;
  timezone?: string;
  now: number;
}): string | null {
  const zone = timezone && timezone.length > 0 ? timezone : "UTC";
  const first = zonedInstant(scheduledAt, zone);
  if (first === null) {
    return null;
  }
  if (first > now) {
    return scheduledAt;
  }
  // DST-safe shift
  let weeks = Math.max(0, Math.floor((now - first) / WEEK_MS) - 1);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = addWholeWeeks(scheduledAt, weeks);
    if (candidate === null) {
      return null;
    }
    const instant = zonedInstant(candidate, zone);
    if (instant === null) {
      return null;
    }
    if (instant > now) {
      return candidate;
    }
    weeks += 1;
  }
  return null;
}

function configTimezone(config: unknown): string | undefined {
  if (typeof config !== "object" || config === null) {
    return undefined;
  }
  if (
    "defaultTimezone" in config &&
    typeof config.defaultTimezone === "string"
  ) {
    return config.defaultTimezone;
  }
  return undefined;
}

function copiedConfig({
  config,
  copiedFrom,
}: {
  config: unknown;
  copiedFrom: string | undefined;
}): unknown {
  if (typeof config !== "object" || config === null) {
    return config;
  }
  const rest = Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== "scheduleCopiedFrom"),
  );
  return copiedFrom ? { ...rest, scheduleCopiedFrom: copiedFrom } : rest;
}

type Broadcast = typeof schema.broadcast.$inferSelect;
type MessageTemplate = typeof schema.messageTemplate.$inferSelect;

async function upsertInlineTemplate({
  tx,
  source,
  broadcastId,
  keepDraft,
}: {
  tx: Db;
  source: MessageTemplate;
  broadcastId: string;
  keepDraft: boolean;
}): Promise<string> {
  const draft = keepDraft ? source.draft : null;
  const id = getBroadcastMessageTemplateId({
    workspaceId: source.workspaceId,
    broadcastId,
  });
  const name = getBroadcastMessageTemplateName({ broadcastId });
  await tx
    .insert(schema.messageTemplate)
    .values({
      id,
      workspaceId: source.workspaceId,
      name,
      definition: source.definition,
      draft,
      resourceType: "Internal",
    })
    .onConflictDoUpdate({
      target: schema.messageTemplate.id,
      set: {
        definition: source.definition,
        draft,
      },
    });
  return id;
}

export async function cloneBroadcast({
  tx,
  original,
  name,
  now,
}: {
  tx: Db;
  original: Broadcast;
  name: string;
  now: number;
}): Promise<Result<DuplicateBroadcastResponse, DuplicateBroadcastError>> {
  const { workspaceId } = original;
  const id = randomUUID();
  let { messageTemplateId, segmentId } = original;

  if (original.version === "V2") {
    if (messageTemplateId) {
      const template = await tx.query.messageTemplate.findFirst({
        where: and(
          eq(schema.messageTemplate.id, messageTemplateId),
          eq(schema.messageTemplate.workspaceId, workspaceId),
        ),
      });
      if (
        template &&
        (template.resourceType === "Internal" ||
          template.id ===
            getBroadcastMessageTemplateId({
              workspaceId,
              broadcastId: original.id,
            }))
      ) {
        messageTemplateId = await upsertInlineTemplate({
          tx,
          source: template,
          broadcastId: id,
          keepDraft: true,
        });
      }
    }
    if (segmentId) {
      const segment = await tx.query.segment.findFirst({
        where: and(
          eq(schema.segment.id, segmentId),
          eq(schema.segment.workspaceId, workspaceId),
        ),
      });
      if (
        segment &&
        (segment.resourceType === "Internal" ||
          segment.id ===
            getBroadcastSegmentId({ workspaceId, broadcastId: original.id }))
      ) {
        const cloneId = getBroadcastSegmentId({ workspaceId, broadcastId: id });
        await tx.insert(schema.segment).values({
          id: cloneId,
          workspaceId,
          name: getBroadcastSegmentName({ broadcastId: id }),
          definition: segment.definition,
          resourceType: "Internal",
          subscriptionGroupId: segment.subscriptionGroupId,
          status: "NotStarted",
        });
        segmentId = cloneId;
      }
    }
  }

  let scheduledAt: string | null = null;
  if (original.scheduledAt) {
    scheduledAt = shiftScheduleToFuture({
      scheduledAt: original.scheduledAt,
      timezone: configTimezone(original.config),
      now,
    });
  }

  const [inserted] = await tx
    .insert(schema.broadcast)
    .values({
      id,
      workspaceId,
      name,
      journeyId: original.journeyId,
      messageTemplateId,
      segmentId,
      subscriptionGroupId: original.subscriptionGroupId,
      config: copiedConfig({
        config: original.config,
        copiedFrom:
          original.version === "V2" && scheduledAt ? original.name : undefined,
      }),
      version: original.version,
      scheduledAt,
    })
    .returning({
      id: schema.broadcast.id,
      name: schema.broadcast.name,
    });
  if (!inserted) {
    return err({
      type: DuplicateBroadcastErrorTypeEnum.NotFound,
      message: "Failed to duplicate broadcast",
    });
  }
  return ok({
    ...inserted,
    scheduleCopiedFrom: scheduledAt ? original.name : undefined,
  });
}

export async function separateBroadcastTemplate({
  workspaceId,
  broadcastId,
}: SeparateBroadcastTemplateRequest): Promise<
  Result<SeparateBroadcastTemplateResponse, DuplicateBroadcastError>
> {
  return db().transaction(async (tx) => {
    const [broadcast] = await tx
      .select()
      .from(schema.broadcast)
      .where(
        and(
          eq(schema.broadcast.id, broadcastId),
          eq(schema.broadcast.workspaceId, workspaceId),
        ),
      )
      .for("update");
    if (!broadcast) {
      return err({
        type: DuplicateBroadcastErrorTypeEnum.NotFound,
        message: "Broadcast not found",
      });
    }
    if (broadcast.statusV2 !== "Draft" || broadcast.triggeredAt) {
      return err({
        type: DuplicateBroadcastErrorTypeEnum.NotDraft,
        message: "Only draft broadcasts can change their template",
      });
    }
    const inlineId = getBroadcastMessageTemplateId({
      workspaceId,
      broadcastId,
    });
    const template = broadcast.messageTemplateId
      ? await tx.query.messageTemplate.findFirst({
          where: and(
            eq(schema.messageTemplate.id, broadcast.messageTemplateId),
            eq(schema.messageTemplate.workspaceId, workspaceId),
          ),
        })
      : undefined;
    if (
      !template ||
      template.id === inlineId ||
      template.resourceType === "Internal"
    ) {
      return err({
        type: DuplicateBroadcastErrorTypeEnum.NoSharedTemplate,
        message: "Broadcast does not use a shared template",
      });
    }
    const messageTemplateId = await upsertInlineTemplate({
      tx,
      source: template,
      broadcastId,
      keepDraft: false,
    });
    await tx
      .update(schema.broadcast)
      .set({ messageTemplateId })
      .where(
        and(
          eq(schema.broadcast.id, broadcastId),
          eq(schema.broadcast.workspaceId, workspaceId),
        ),
      );
    return ok({ messageTemplateId });
  });
}
