import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { ok } from "neverthrow";

import {
  BROADCAST_EXCLUSION_MESSAGES,
  findBroadcastExclusionError,
  upsertBroadcastV2,
} from "./broadcasts";
import {
  BroadcastRecipientSource,
  getBroadcastRecipientFilters,
  sendMessagesFactory,
} from "./broadcasts/activities";
import { db, insert } from "./db";
import * as schema from "./db/schema";
import { insertSegmentAssignments } from "./segments";
import {
  getSubscriptionGroupSegmentName,
  upsertSubscriptionGroup,
} from "./subscriptionGroups";
import {
  BroadcastV2Config,
  ChannelType,
  EmailProviderType,
  EmailTemplateResource,
  InternalEventType,
  MessageSendSuccess,
  SegmentDefinition,
  SegmentNodeType,
  SubscriptionGroupType,
  UserPropertyDefinitionType,
} from "./types";
import { insertUserPropertyAssignments } from "./userProperties";
import { getUsers } from "./users";
import { createWorkspace } from "./workspaces";

const everyone: SegmentDefinition = {
  entryNode: { type: SegmentNodeType.Everyone, id: "1" },
  nodes: [],
};

const successResult: MessageSendSuccess = {
  type: InternalEventType.MessageSent,
  variant: {
    type: ChannelType.Email,
    from: "test@test.com",
    body: "test",
    to: "test@test.com",
    subject: "test",
    headers: {},
    replyTo: "test@test.com",
    provider: { type: EmailProviderType.Test },
  },
};

describe("findBroadcastExclusionError", () => {
  const base: Parameters<typeof findBroadcastExclusionError>[0] = {
    excludeSubscriptionGroupIds: [],
    excludeSegmentIds: [],
    knownSubscriptionGroupIds: ["g1", "g2"],
    knownSegmentIds: ["s1", "s2"],
  };

  it("accepts nothing, and known ids different from the include filters", () => {
    expect(findBroadcastExclusionError(base)).toBeNull();
    expect(
      findBroadcastExclusionError({
        ...base,
        subscriptionGroupId: "g1",
        segmentId: "s1",
        excludeSubscriptionGroupIds: ["g2"],
        excludeSegmentIds: ["s2"],
      }),
    ).toBeNull();
  });

  it("rejects ids that are not known in the workspace", () => {
    expect(
      findBroadcastExclusionError({
        ...base,
        excludeSubscriptionGroupIds: ["other"],
      }),
    ).toBe(BROADCAST_EXCLUSION_MESSAGES.missing);
    expect(
      findBroadcastExclusionError({ ...base, excludeSegmentIds: ["other"] }),
    ).toBe(BROADCAST_EXCLUSION_MESSAGES.missing);
  });

  it("rejects an exclusion equal to the include group or segment", () => {
    expect(
      findBroadcastExclusionError({
        ...base,
        subscriptionGroupId: "g1",
        excludeSubscriptionGroupIds: ["g1"],
      }),
    ).toBe(BROADCAST_EXCLUSION_MESSAGES.sameGroup);
    expect(
      findBroadcastExclusionError({
        ...base,
        segmentId: "s1",
        excludeSegmentIds: ["s1"],
      }),
    ).toBe(BROADCAST_EXCLUSION_MESSAGES.sameSegment);
  });

  it("does not compare against a cleared include filter", () => {
    expect(
      findBroadcastExclusionError({
        ...base,
        subscriptionGroupId: null,
        segmentId: null,
        excludeSubscriptionGroupIds: ["g1"],
        excludeSegmentIds: ["s1"],
      }),
    ).toBeNull();
  });
});

describe("broadcast exclusions", () => {
  let workspaceId: string;
  let includeGroupId: string;
  let dncGroupId: string;
  let includeSegmentId: string;
  let excludedSegmentId: string;
  let idPropertyId: string;
  let emailPropertyId: string;
  let messageTemplateId: string;
  const users = {
    a: randomUUID(),
    b: randomUUID(),
    c: randomUUID(),
    d: randomUUID(),
    e: randomUUID(),
    f: randomUUID(),
    g: randomUUID(),
    h: randomUUID(),
  };

  async function createGroup(name: string): Promise<string> {
    const id = randomUUID();
    await upsertSubscriptionGroup({
      id,
      name,
      workspaceId,
      type: SubscriptionGroupType.OptIn,
      channel: ChannelType.Email,
    }).then(unwrap);
    return id;
  }

  async function groupSegmentId(groupId: string): Promise<string> {
    const segment = await db().query.segment.findFirst({
      where: (seg) =>
        and(
          eq(seg.workspaceId, workspaceId),
          eq(seg.name, getSubscriptionGroupSegmentName(groupId)),
        ),
    });
    if (!segment) {
      throw new Error("Subscription group segment not found");
    }
    return segment.id;
  }

  async function createSegment(name: string): Promise<string> {
    const [row] = await db()
      .insert(schema.segment)
      .values({ workspaceId, name, definition: everyone })
      .returning();
    return row!.id;
  }

  async function seedMembership() {
    const includeGroupSegment = await groupSegmentId(includeGroupId);
    const dncGroupSegment = await groupSegmentId(dncGroupId);
    const all = Object.values(users);
    await insertUserPropertyAssignments(
      all.flatMap((userId) => [
        {
          workspaceId,
          userId,
          userPropertyId: idPropertyId,
          value: userId,
        },
        {
          workspaceId,
          userId,
          userPropertyId: emailPropertyId,
          value: `${userId}@test.com`,
        },
      ]),
    );
    const inGroup = [
      users.a,
      users.b,
      users.c,
      users.d,
      users.e,
      users.f,
      users.h,
    ];
    await insertSegmentAssignments([
      ...inGroup.map((userId) => ({
        workspaceId,
        userId,
        segmentId: includeGroupSegment,
        inSegment: true,
      })),
      ...[users.b, users.d, users.f, users.g].map((userId) => ({
        workspaceId,
        userId,
        segmentId: dncGroupSegment,
        inSegment: true,
      })),
      ...[users.c, users.d].map((userId) => ({
        workspaceId,
        userId,
        segmentId: excludedSegmentId,
        inSegment: true,
      })),
      {
        workspaceId,
        userId: users.h,
        segmentId: excludedSegmentId,
        inSegment: false,
      },
      ...[users.e, users.f].map((userId) => ({
        workspaceId,
        userId,
        segmentId: includeSegmentId,
        inSegment: true,
      })),
    ]);
  }

  beforeEach(async () => {
    workspaceId = unwrap(
      await createWorkspace({
        id: randomUUID(),
        name: `workspace-${randomUUID()}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ).id;
    idPropertyId = (
      await insert({
        table: schema.userProperty,
        values: {
          workspaceId,
          name: "id",
          definition: { type: UserPropertyDefinitionType.Id },
        },
      }).then(unwrap)
    ).id;
    emailPropertyId = (
      await insert({
        table: schema.userProperty,
        values: {
          workspaceId,
          name: "email",
          definition: {
            type: UserPropertyDefinitionType.Trait,
            path: "email",
          },
        },
      }).then(unwrap)
    ).id;
    includeGroupId = await createGroup("Newsletter");
    dncGroupId = await createGroup("Do not send");
    includeSegmentId = await createSegment("Engaged");
    excludedSegmentId = await createSegment("Complained");
    messageTemplateId = (
      await insert({
        table: schema.messageTemplate,
        values: {
          workspaceId,
          name: `template-${randomUUID()}`,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "hi",
          } satisfies EmailTemplateResource,
        },
      }).then(unwrap)
    ).id;
  });

  describe("upsertBroadcastV2 validation", () => {
    const message = { type: ChannelType.Email } as const;

    it("stores and returns exclusions that belong to the workspace", async () => {
      const result = unwrap(
        await upsertBroadcastV2({
          workspaceId,
          name: "with exclusions",
          subscriptionGroupId: includeGroupId,
          segmentId: includeSegmentId,
          config: {
            type: "V2",
            message,
            excludeSubscriptionGroupIds: [dncGroupId],
            excludeSegmentIds: [excludedSegmentId],
          },
        }),
      );
      expect(result.config.excludeSubscriptionGroupIds).toEqual([dncGroupId]);
      expect(result.config.excludeSegmentIds).toEqual([excludedSegmentId]);
    });

    it("rejects an excluded group or segment equal to the include one", async () => {
      const sameGroup = await upsertBroadcastV2({
        workspaceId,
        name: "same group",
        subscriptionGroupId: includeGroupId,
        config: {
          type: "V2",
          message,
          excludeSubscriptionGroupIds: [includeGroupId],
        },
      });
      expect(sameGroup.isErr() && sameGroup.error.message).toBe(
        BROADCAST_EXCLUSION_MESSAGES.sameGroup,
      );
      const sameSegment = await upsertBroadcastV2({
        workspaceId,
        name: "same segment",
        subscriptionGroupId: includeGroupId,
        segmentId: includeSegmentId,
        config: {
          type: "V2",
          message,
          excludeSegmentIds: [includeSegmentId],
        },
      });
      expect(sameSegment.isErr() && sameSegment.error.message).toBe(
        BROADCAST_EXCLUSION_MESSAGES.sameSegment,
      );
    });

    it("rejects exclusions from another workspace", async () => {
      const otherWorkspaceId = unwrap(
        await createWorkspace({
          id: randomUUID(),
          name: `workspace-${randomUUID()}`,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      ).id;
      const [foreignSegment] = await db()
        .insert(schema.segment)
        .values({
          workspaceId: otherWorkspaceId,
          name: "Foreign",
          definition: everyone,
        })
        .returning();
      const foreignGroup = randomUUID();
      await upsertSubscriptionGroup({
        id: foreignGroup,
        name: "Foreign group",
        workspaceId: otherWorkspaceId,
        type: SubscriptionGroupType.OptIn,
        channel: ChannelType.Email,
      }).then(unwrap);

      const group = await upsertBroadcastV2({
        workspaceId,
        name: "foreign group",
        subscriptionGroupId: includeGroupId,
        config: {
          type: "V2",
          message,
          excludeSubscriptionGroupIds: [foreignGroup],
        },
      });
      expect(group.isErr() && group.error.message).toBe(
        BROADCAST_EXCLUSION_MESSAGES.missing,
      );
      const segment = await upsertBroadcastV2({
        workspaceId,
        name: "foreign segment",
        subscriptionGroupId: includeGroupId,
        config: {
          type: "V2",
          message,
          excludeSegmentIds: [foreignSegment!.id],
        },
      });
      expect(segment.isErr() && segment.error.message).toBe(
        BROADCAST_EXCLUSION_MESSAGES.missing,
      );
    });

    it("validates stored exclusions when only the include group changes", async () => {
      const created = unwrap(
        await upsertBroadcastV2({
          workspaceId,
          name: "later change",
          subscriptionGroupId: includeGroupId,
          config: {
            type: "V2",
            message,
            excludeSubscriptionGroupIds: [dncGroupId],
          },
        }),
      );
      const changed = await upsertBroadcastV2({
        workspaceId,
        id: created.id,
        subscriptionGroupId: dncGroupId,
      });
      expect(changed.isErr() && changed.error.message).toBe(
        BROADCAST_EXCLUSION_MESSAGES.sameGroup,
      );
    });
  });

  describe("recipient selection", () => {
    const message = { type: ChannelType.Email } as const;

    function broadcastWith(
      overrides: Partial<BroadcastV2Config> & { segmentId?: string },
    ): BroadcastRecipientSource {
      const { segmentId, ...configOverrides } = overrides;
      return {
        segmentId,
        subscriptionGroupId: includeGroupId,
        config: { type: "V2", message, ...configOverrides },
      };
    }

    async function select(
      broadcast: BroadcastRecipientSource,
    ): Promise<string[]> {
      const result = unwrap(
        await getUsers(
          {
            workspaceId,
            limit: 100,
            ...getBroadcastRecipientFilters(broadcast),
          },
          { allowInternalSegment: true, throwOnError: true },
        ),
      );
      return result.users.map((user) => user.id).sort();
    }

    function ids(...keys: (keyof typeof users)[]): string[] {
      return keys.map((key) => users[key]).sort();
    }

    beforeEach(async () => {
      await seedMembership();
    });

    it("keeps today's selection when nothing is excluded", async () => {
      expect(await select(broadcastWith({}))).toEqual(
        ids("a", "b", "c", "d", "e", "f", "h"),
      );
      expect(
        await select(
          broadcastWith({
            excludeSubscriptionGroupIds: [],
            excludeSegmentIds: [],
          }),
        ),
      ).toEqual(ids("a", "b", "c", "d", "e", "f", "h"));
    });

    it("removes members of an excluded subscription group", async () => {
      expect(
        await select(
          broadcastWith({ excludeSubscriptionGroupIds: [dncGroupId] }),
        ),
      ).toEqual(ids("a", "c", "e", "h"));
    });

    it("removes members of an excluded segment but not explicit non-members", async () => {
      expect(
        await select(broadcastWith({ excludeSegmentIds: [excludedSegmentId] })),
      ).toEqual(ids("a", "b", "e", "f", "h"));
    });

    it("removes members of both", async () => {
      expect(
        await select(
          broadcastWith({
            excludeSubscriptionGroupIds: [dncGroupId],
            excludeSegmentIds: [excludedSegmentId],
          }),
        ),
      ).toEqual(ids("a", "e", "h"));
    });

    it("applies exclusions on top of the include segment", async () => {
      expect(
        await select(
          broadcastWith({
            segmentId: includeSegmentId,
            excludeSubscriptionGroupIds: [dncGroupId],
          }),
        ),
      ).toEqual(ids("e"));
    });

    it("sends only to selected users", async () => {
      const broadcastId = randomUUID();
      await insert({
        table: schema.broadcast,
        values: {
          id: broadcastId,
          workspaceId,
          name: "exclusion send",
          statusV2: "Running",
          version: "V2",
          messageTemplateId,
          subscriptionGroupId: includeGroupId,
          config: {
            type: "V2",
            message,
            excludeSubscriptionGroupIds: [dncGroupId],
            excludeSegmentIds: [excludedSegmentId],
          },
        },
      }).then(unwrap);
      const sender = jest.fn().mockResolvedValue(ok(successResult));
      const response = await sendMessagesFactory(sender)({
        workspaceId,
        broadcastId,
        now: Date.now(),
        limit: 100,
      });
      expect(response.messagesSent).toBe(3);
      expect(
        sender.mock.calls
          .map(([params]: [{ userId: string }]) => params.userId)
          .sort(),
      ).toEqual(ids("a", "e", "h"));
    });

    it("refuses to send when an excluded segment was deleted", async () => {
      const broadcastId = randomUUID();
      await insert({
        table: schema.broadcast,
        values: {
          id: broadcastId,
          workspaceId,
          name: "missing exclusion",
          statusV2: "Running",
          version: "V2",
          messageTemplateId,
          subscriptionGroupId: includeGroupId,
          config: {
            type: "V2",
            message,
            excludeSegmentIds: [excludedSegmentId],
          },
        },
      }).then(unwrap);
      await db()
        .delete(schema.segment)
        .where(eq(schema.segment.id, excludedSegmentId));
      const sender = jest.fn().mockResolvedValue(ok(successResult));
      await expect(
        sendMessagesFactory(sender)({
          workspaceId,
          broadcastId,
          now: Date.now(),
          limit: 100,
        }),
      ).rejects.toThrow("no longer exists");
      expect(sender).not.toHaveBeenCalled();
    });
  });
});
