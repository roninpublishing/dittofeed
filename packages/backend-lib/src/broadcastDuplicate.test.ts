import { randomUUID } from "crypto";
import { zonedTimeToUtc } from "date-fns-tz";
import { and, eq } from "drizzle-orm";
import {
  getBroadcastMessageTemplateId,
  getBroadcastSegmentId,
} from "isomorphic-lib/src/broadcasts";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { BroadcastV2Config } from "isomorphic-lib/src/types";
import { Result } from "neverthrow";

import {
  separateBroadcastTemplate,
  shiftScheduleToFuture,
} from "./broadcastDuplicate";
import { clearScheduleCopyNote, upsertBroadcastV2 } from "./broadcasts";
import { db } from "./db";
import * as schema from "./db/schema";
import { duplicateBroadcast, duplicateResource } from "./resources";
import { SegmentDefinition, SegmentNodeType } from "./types";
import { createWorkspace } from "./workspaces";

const emailDefinition = (body: string) => ({
  type: "Email",
  from: "news@example.com",
  subject: "Weekly",
  body,
});

const segmentDefinition: SegmentDefinition = {
  entryNode: { type: SegmentNodeType.Everyone, id: "1" },
  nodes: [],
};

async function setup() {
  const workspace = unwrap(
    await createWorkspace({
      id: randomUUID(),
      name: `workspace-${randomUUID()}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
  const workspaceId = workspace.id;
  const subscriptionGroup = (
    await db()
      .insert(schema.subscriptionGroup)
      .values({
        workspaceId,
        name: `group-${randomUUID()}`,
        type: "OptOut",
        channel: "Email",
      })
      .returning()
  )[0]!;

  async function createBroadcast({
    inline,
    scheduledAt,
    timezone,
  }: {
    inline: boolean;
    scheduledAt?: string;
    timezone?: string;
  }) {
    const id = randomUUID();
    let messageTemplateId: string;
    let segmentId: string;
    if (inline) {
      messageTemplateId = getBroadcastMessageTemplateId({
        workspaceId,
        broadcastId: id,
      });
      segmentId = getBroadcastSegmentId({ workspaceId, broadcastId: id });
      await db()
        .insert(schema.messageTemplate)
        .values({
          id: messageTemplateId,
          workspaceId,
          name: `Broadcast - ${id}`,
          resourceType: "Internal",
          definition: emailDefinition("original body"),
          draft: emailDefinition("original draft"),
        });
      await db()
        .insert(schema.segment)
        .values({
          id: segmentId,
          workspaceId,
          name: `Broadcast - ${id}`,
          resourceType: "Internal",
          status: "NotStarted",
          definition: segmentDefinition,
        });
    } else {
      messageTemplateId = randomUUID();
      segmentId = randomUUID();
      await db()
        .insert(schema.messageTemplate)
        .values({
          id: messageTemplateId,
          workspaceId,
          name: `Named template ${id}`,
          definition: emailDefinition("named body"),
        });
      await db()
        .insert(schema.segment)
        .values({
          id: segmentId,
          workspaceId,
          name: `Named segment ${id}`,
          definition: segmentDefinition,
        });
    }
    const [row] = await db()
      .insert(schema.broadcast)
      .values({
        id,
        workspaceId,
        name: `Week ${id}`,
        version: "V2",
        messageTemplateId,
        segmentId,
        subscriptionGroupId: subscriptionGroup.id,
        scheduledAt,
        config: {
          type: "V2",
          message: { type: "Email" },
          defaultTimezone: timezone,
          rateLimit: 10,
        },
      })
      .returning();
    return row!;
  }

  return { workspaceId, createBroadcast };
}

async function templateOf(id: string) {
  return db().query.messageTemplate.findFirst({
    where: eq(schema.messageTemplate.id, id),
  });
}

function errorType(result: Result<unknown, { type: string }>) {
  return result.isErr() ? result.error.type : undefined;
}

describe("shiftScheduleToFuture", () => {
  const now = Date.parse("2026-03-12T12:00:00Z");

  it("keeps a schedule that is already in the future", () => {
    expect(
      shiftScheduleToFuture({
        scheduledAt: "2026-03-13 13:00:00",
        timezone: "America/New_York",
        now,
      }),
    ).toBe("2026-03-13 13:00:00");
  });

  it("moves a past schedule forward by whole weeks and keeps wall-clock time across DST", () => {
    // across DST change
    expect(
      shiftScheduleToFuture({
        scheduledAt: "2026-03-03 13:00:00",
        timezone: "America/New_York",
        now,
      }),
    ).toBe("2026-03-17 13:00:00");
  });

  it("does not return a schedule at or before now", () => {
    // exactly now
    const exactly = Date.parse("2026-03-17T17:00:00Z");
    expect(
      shiftScheduleToFuture({
        scheduledAt: "2026-03-10 13:00:00",
        timezone: "America/New_York",
        now: exactly,
      }),
    ).toBe("2026-03-24 13:00:00");
  });

  it("uses the schedule timezone when deciding whether it is past", () => {
    // Tokyo past
    expect(
      shiftScheduleToFuture({
        scheduledAt: "2026-03-12 08:00:00",
        timezone: "Asia/Tokyo",
        now,
      }),
    ).toBe("2026-03-19 08:00:00");
  });

  it("returns null for an unusable timezone", () => {
    expect(
      shiftScheduleToFuture({
        scheduledAt: "2026-03-03 13:00:00",
        timezone: "Not/AZone",
        now,
      }),
    ).toBeNull();
  });
});

describe("duplicateBroadcast", () => {
  it("clones the inline template and segment so edits to the copy leave the original alone", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: true });

    const copy = unwrap(
      await duplicateBroadcast({ workspaceId, broadcastId: original.id }),
    );

    const copyRow = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;
    expect(copyRow.statusV2).toBe("Draft");
    expect(copyRow.messageTemplateId).toBe(
      getBroadcastMessageTemplateId({ workspaceId, broadcastId: copy.id }),
    );
    expect(copyRow.messageTemplateId).not.toBe(original.messageTemplateId);
    expect(copyRow.segmentId).toBe(
      getBroadcastSegmentId({ workspaceId, broadcastId: copy.id }),
    );
    expect(copyRow.segmentId).not.toBe(original.segmentId);
    expect(copyRow.config).toEqual(original.config);

    const copyTemplate = (await templateOf(copyRow.messageTemplateId!))!;
    expect(copyTemplate.resourceType).toBe("Internal");
    expect(copyTemplate.definition).toEqual(emailDefinition("original body"));
    expect(copyTemplate.draft).toEqual(emailDefinition("original draft"));

    await db()
      .update(schema.messageTemplate)
      .set({ definition: emailDefinition("edited in copy") })
      .where(eq(schema.messageTemplate.id, copyRow.messageTemplateId!));
    await db()
      .update(schema.segment)
      .set({
        definition: { entryNode: { type: "Everyone", id: "2" }, nodes: [] },
      })
      .where(eq(schema.segment.id, copyRow.segmentId!));

    expect((await templateOf(original.messageTemplateId!))?.definition).toEqual(
      emailDefinition("original body"),
    );
    const originalSegment = await db().query.segment.findFirst({
      where: eq(schema.segment.id, original.segmentId!),
    });
    expect(originalSegment?.definition).toEqual(segmentDefinition);
  });

  it("keeps a named template and a named segment shared", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: false });

    const copy = unwrap(
      await duplicateBroadcast({ workspaceId, broadcastId: original.id }),
    );
    const copyRow = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;

    expect(copyRow.messageTemplateId).toBe(original.messageTemplateId);
    expect(copyRow.segmentId).toBe(original.segmentId);
    expect(copyRow.subscriptionGroupId).toBe(original.subscriptionGroupId);
  });

  it("copies the schedule and timezone shifted to the next future occurrence", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({
      inline: false,
      scheduledAt: "2024-01-09 13:00:00",
      timezone: "America/New_York",
    });

    const copy = unwrap(
      await duplicateBroadcast({ workspaceId, broadcastId: original.id }),
    );
    const copyRow = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;

    expect(copy.scheduleCopiedFrom).toBe(original.name);
    expect(copyRow.statusV2).toBe("Draft");
    expect(copyRow.config).toMatchObject({
      defaultTimezone: "America/New_York",
      scheduleCopiedFrom: original.name,
    });
    expect(copyRow.scheduledAt).toMatch(/^\d{4}-\d{2}-\d{2} 13:00:00$/);
    const shifted = new Date(`${copyRow.scheduledAt!.replace(" ", "T")}Z`);
    expect(shifted.getUTCDay()).toBe(2);
    const instant = zonedTimeToUtc(
      copyRow.scheduledAt!,
      "America/New_York",
    ).getTime();
    expect(instant).toBeGreaterThan(Date.now());
    expect(instant).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const originalAfter = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, original.id),
    });
    expect(originalAfter?.scheduledAt).toBe("2024-01-09 13:00:00");
  });

  it("leaves a broadcast without a schedule unscheduled and uses an explicit name", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: true });

    const copy = unwrap(
      await duplicateBroadcast({
        workspaceId,
        broadcastId: original.id,
        name: "  Week 2  ",
      }),
    );

    expect(copy.name).toBe("Week 2");
    expect(copy.scheduleCopiedFrom).toBeUndefined();
    const row = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    });
    expect(row?.scheduledAt).toBeNull();
    expect(row?.config).not.toHaveProperty("scheduleCopiedFrom");
  });

  it("rejects a taken, blank or unknown broadcast", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: true });

    const taken = await duplicateBroadcast({
      workspaceId,
      broadcastId: original.id,
      name: original.name,
    });
    expect(errorType(taken)).toBe("NameConflict");
    const blank = await duplicateBroadcast({
      workspaceId,
      broadcastId: original.id,
      name: "   ",
    });
    expect(errorType(blank)).toBe("InvalidName");
    const missing = await duplicateBroadcast({
      workspaceId,
      broadcastId: randomUUID(),
    });
    expect(errorType(missing)).toBe("NotFound");
  });

  it("clones the inline email for the list duplicate path too", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: true });

    const copy = unwrap(
      await duplicateResource({
        workspaceId,
        name: original.name,
        resourceType: "Broadcast",
      }),
    );
    const row = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;
    expect(row.messageTemplateId).toBe(
      getBroadcastMessageTemplateId({ workspaceId, broadcastId: copy.id }),
    );
  });
});

describe("separateBroadcastTemplate", () => {
  it("replaces a shared named template with an inline copy and leaves the named template unchanged", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({ inline: false });
    const copy = unwrap(
      await duplicateBroadcast({ workspaceId, broadcastId: original.id }),
    );

    const { messageTemplateId } = unwrap(
      await separateBroadcastTemplate({ workspaceId, broadcastId: copy.id }),
    );

    expect(messageTemplateId).toBe(
      getBroadcastMessageTemplateId({ workspaceId, broadcastId: copy.id }),
    );
    const row = await db().query.broadcast.findFirst({
      where: and(
        eq(schema.broadcast.id, copy.id),
        eq(schema.broadcast.workspaceId, workspaceId),
      ),
    });
    expect(row?.messageTemplateId).toBe(messageTemplateId);
    const inline = (await templateOf(messageTemplateId))!;
    expect(inline.resourceType).toBe("Internal");
    expect(inline.definition).toEqual(emailDefinition("named body"));

    await db()
      .update(schema.messageTemplate)
      .set({ definition: emailDefinition("edited in copy") })
      .where(eq(schema.messageTemplate.id, messageTemplateId));
    expect((await templateOf(original.messageTemplateId!))?.definition).toEqual(
      emailDefinition("named body"),
    );
    const originalRow = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, original.id),
    });
    expect(originalRow?.messageTemplateId).toBe(original.messageTemplateId);
  });

  it("copies the published body and no draft when the named template has unpublished edits", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const named = await createBroadcast({ inline: false });
    await db()
      .update(schema.messageTemplate)
      .set({ draft: emailDefinition("unpublished draft") })
      .where(eq(schema.messageTemplate.id, named.messageTemplateId!));

    const { messageTemplateId } = unwrap(
      await separateBroadcastTemplate({ workspaceId, broadcastId: named.id }),
    );

    const inline = (await templateOf(messageTemplateId))!;
    expect(inline.definition).toEqual(emailDefinition("named body"));
    expect(inline.draft).toBeNull();
    expect((await templateOf(named.messageTemplateId!))?.draft).toEqual(
      emailDefinition("unpublished draft"),
    );
  });

  it("refuses an inline template and a non-draft broadcast", async () => {
    const { workspaceId, createBroadcast } = await setup();
    const inline = await createBroadcast({ inline: true });
    const result = await separateBroadcastTemplate({
      workspaceId,
      broadcastId: inline.id,
    });
    expect(errorType(result)).toBe("NoSharedTemplate");

    const named = await createBroadcast({ inline: false });
    await db()
      .update(schema.broadcast)
      .set({ statusV2: "Scheduled" })
      .where(eq(schema.broadcast.id, named.id));
    const locked = await separateBroadcastTemplate({
      workspaceId,
      broadcastId: named.id,
    });
    expect(errorType(locked)).toBe("NotDraft");
    const row = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, named.id),
    });
    expect(row?.messageTemplateId).toBe(named.messageTemplateId);
  });
});

describe("schedule copy note", () => {
  const copiedConfig: BroadcastV2Config = {
    type: "V2",
    message: { type: "Email" },
    defaultTimezone: "America/New_York",
    rateLimit: 10,
  };

  async function scheduledCopy() {
    const { workspaceId, createBroadcast } = await setup();
    const original = await createBroadcast({
      inline: false,
      scheduledAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " "),
      timezone: "America/New_York",
    });
    const copy = unwrap(
      await duplicateBroadcast({ workspaceId, broadcastId: original.id }),
    );
    const row = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;
    return { workspaceId, original, copy, row };
  }

  it("is stored on the copy and left off the original", async () => {
    const { original, row } = await scheduledCopy();
    expect(row.config).toMatchObject({ scheduleCopiedFrom: original.name });
    const originalAfter = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, original.id),
    });
    expect(originalAfter?.config).not.toHaveProperty("scheduleCopiedFrom");
  });

  it("survives edits that leave the schedule alone", async () => {
    const { workspaceId, original, copy, row } = await scheduledCopy();
    const result = unwrap(
      await upsertBroadcastV2({
        workspaceId,
        id: copy.id,
        name: "Renamed copy",
        config: { ...copiedConfig, scheduleCopiedFrom: original.name },
        scheduledAt: row.scheduledAt,
      }),
    );
    expect(result.config.scheduleCopiedFrom).toBe(original.name);
  });

  it("is cleared when the scheduled time changes", async () => {
    const { workspaceId, copy } = await scheduledCopy();
    const result = unwrap(
      await upsertBroadcastV2({
        workspaceId,
        id: copy.id,
        scheduledAt: "2031-05-05 09:30:00",
      }),
    );
    expect(result.config.scheduleCopiedFrom).toBeUndefined();
    expect(result.config.defaultTimezone).toBe("America/New_York");
    const stored = await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    });
    expect(stored?.config).not.toHaveProperty("scheduleCopiedFrom");
  });

  it("is cleared when the timezone changes", async () => {
    const { workspaceId, original, copy } = await scheduledCopy();
    const result = unwrap(
      await upsertBroadcastV2({
        workspaceId,
        id: copy.id,
        config: {
          ...copiedConfig,
          defaultTimezone: "America/Chicago",
          scheduleCopiedFrom: original.name,
        },
      }),
    );
    expect(result.config.scheduleCopiedFrom).toBeUndefined();
    expect(result.config.defaultTimezone).toBe("America/Chicago");
  });

  it("is cleared when the schedule is switched to immediate", async () => {
    const { workspaceId, copy } = await scheduledCopy();
    const result = unwrap(
      await upsertBroadcastV2({
        workspaceId,
        id: copy.id,
        scheduledAt: null,
      }),
    );
    expect(result.config.scheduleCopiedFrom).toBeUndefined();
    expect(result.scheduledAt).toBeUndefined();
  });

  it("is cleared when the client sends the config without it", async () => {
    const { workspaceId, copy } = await scheduledCopy();
    const result = unwrap(
      await upsertBroadcastV2({
        workspaceId,
        id: copy.id,
        config: {
          type: "V2",
          message: { type: "Email" },
          defaultTimezone: "America/New_York",
        },
      }),
    );
    expect(result.config.scheduleCopiedFrom).toBeUndefined();
  });
});

describe("clearScheduleCopyNote", () => {
  const config = {
    type: "V2" as const,
    message: { type: "Email" as const },
    defaultTimezone: "America/New_York",
    scheduleCopiedFrom: "Week 1",
  };
  const existing = { config, scheduledAt: "2031-05-05 09:30:00" };

  it("keeps the note when nothing about the schedule changes", () => {
    expect(
      clearScheduleCopyNote({
        existing,
        config: undefined,
        scheduledAt: undefined,
      }),
    ).toBeUndefined();
    expect(
      clearScheduleCopyNote({
        existing,
        config,
        scheduledAt: "2031-05-05 09:30:00",
      }),
    ).toBe(config);
  });

  it("drops the note from the stored config when only the date changes", () => {
    expect(
      clearScheduleCopyNote({
        existing,
        config: undefined,
        scheduledAt: "2031-05-06 09:30:00",
      }),
    ).toEqual({
      type: "V2",
      message: { type: "Email" },
      defaultTimezone: "America/New_York",
    });
  });

  it("passes a new broadcast's config through", () => {
    expect(
      clearScheduleCopyNote({
        existing: undefined,
        config,
        scheduledAt: "2031-05-06 09:30:00",
      }),
    ).toBe(config);
  });
});
