import { randomUUID } from "node:crypto";

import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { ok } from "neverthrow";

import { insert } from "../db";
import * as schema from "../db/schema";
import { SendMessageParameters } from "../messaging";
import {
  updateUserSubscriptions,
  upsertSubscriptionGroup,
} from "../subscriptionGroups";
import {
  BackendMessageSendResult,
  BroadcastV2Config,
  ChannelType,
  EmailProviderType,
  EmailTemplateResource,
  IdUserPropertyDefinition,
  InternalEventType,
  MessageSendSuccess,
  MessageTemplate,
  SubscriptionGroupType,
  TraitUserPropertyDefinition,
  UserProperty,
  UserPropertyDefinitionType,
  Workspace,
} from "../types";
import { insertUserPropertyAssignments } from "../userProperties";
import { createWorkspace } from "../workspaces";
import { sendMessagesFactory } from "./activities";

const sent: MessageSendSuccess = {
  type: InternalEventType.MessageSent,
  variant: {
    type: ChannelType.Email,
    from: "test@test.com",
    body: "test",
    to: "test@test.com",
    subject: "test",
    headers: {},
    provider: { type: EmailProviderType.Test },
  },
};

jest.setTimeout(30000);
describe("broadcast sendMessages always send", () => {
  let workspace: Workspace;
  let subscribedUserId: string;
  let unsubscribedUserId: string;
  let subscriptionGroupId: string;
  let template: MessageTemplate;
  let sender: jest.Mock<
    Promise<BackendMessageSendResult>,
    [SendMessageParameters]
  >;

  beforeEach(async () => {
    workspace = await createWorkspace({
      name: `broadcast-always-send-${randomUUID()}`,
    }).then(unwrap);
    const idProperty: UserProperty = await insert({
      table: schema.userProperty,
      values: {
        name: "id",
        workspaceId: workspace.id,
        definition: {
          type: UserPropertyDefinitionType.Id,
        } satisfies IdUserPropertyDefinition,
      },
    }).then(unwrap);
    const emailProperty: UserProperty = await insert({
      table: schema.userProperty,
      values: {
        name: "email",
        workspaceId: workspace.id,
        definition: {
          type: UserPropertyDefinitionType.Trait,
          path: "email",
        } satisfies TraitUserPropertyDefinition,
      },
    }).then(unwrap);
    subscriptionGroupId = randomUUID();
    await upsertSubscriptionGroup({
      id: subscriptionGroupId,
      name: "default",
      workspaceId: workspace.id,
      type: SubscriptionGroupType.OptIn,
      channel: "Email",
    }).then(unwrap);
    template = await insert({
      table: schema.messageTemplate,
      values: {
        workspaceId: workspace.id,
        name: `template-${randomUUID()}`,
        definition: {
          type: ChannelType.Email,
          from: "support@company.com",
          subject: "Receipt",
          body: "Thanks",
        } satisfies EmailTemplateResource,
      },
    }).then(unwrap);
    subscribedUserId = randomUUID();
    unsubscribedUserId = randomUUID();
    await insertUserPropertyAssignments(
      [subscribedUserId, unsubscribedUserId].flatMap((userId, index) => [
        {
          workspaceId: workspace.id,
          userId,
          userPropertyId: idProperty.id,
          value: userId,
        },
        {
          workspaceId: workspace.id,
          userId,
          userPropertyId: emailProperty.id,
          value: `reader-${index}@test.com`,
        },
      ]),
    );
    await updateUserSubscriptions({
      workspaceId: workspace.id,
      userUpdates: [
        {
          userId: subscribedUserId,
          changes: { [subscriptionGroupId]: true },
        },
        {
          userId: unsubscribedUserId,
          changes: { [subscriptionGroupId]: false },
        },
      ],
    });
    sender = jest
      .fn<Promise<BackendMessageSendResult>, [SendMessageParameters]>()
      .mockResolvedValue(ok(sent));
  });

  async function runBroadcast({
    config,
    groupId,
  }: {
    config: BroadcastV2Config;
    groupId?: string;
  }) {
    const broadcastId = randomUUID();
    await insert({
      table: schema.broadcast,
      values: {
        id: broadcastId,
        workspaceId: workspace.id,
        name: `broadcast-${broadcastId}`,
        statusV2: "Running",
        version: "V2",
        messageTemplateId: template.id,
        subscriptionGroupId: groupId,
        config,
      },
    }).then(unwrap);
    return sendMessagesFactory(sender)({
      workspaceId: workspace.id,
      broadcastId,
      now: Date.now(),
      limit: 100,
    });
  }

  it("messages unsubscribed contacts without a subscription group", async () => {
    await runBroadcast({
      config: {
        type: "V2",
        message: { type: ChannelType.Email, alwaysSend: true },
      },
    });
    const calls = sender.mock.calls.map(([params]) => params);
    expect(calls.map((params) => params.userId).sort()).toEqual(
      [subscribedUserId, unsubscribedUserId].sort(),
    );
    for (const params of calls) {
      expect(params).toMatchObject({ alwaysSend: true });
      expect(
        params.channel === ChannelType.Email && params.subscriptionGroupDetails,
      ).toBeUndefined();
    }
  });

  it("keeps the subscription group filter for a normal broadcast", async () => {
    await runBroadcast({
      config: { type: "V2", message: { type: ChannelType.Email } },
      groupId: subscriptionGroupId,
    });
    expect(sender.mock.calls.map(([params]) => params.userId)).toEqual([
      subscribedUserId,
    ]);
    expect(sender.mock.calls[0]?.[0]).not.toHaveProperty("alwaysSend");
  });

  it("refuses a stored always send broadcast that has a subscription group", async () => {
    await expect(
      runBroadcast({
        config: {
          type: "V2",
          message: { type: ChannelType.Email, alwaysSend: true },
        },
        groupId: subscriptionGroupId,
      }),
    ).rejects.toThrow("always send conflicts");
    expect(sender).not.toHaveBeenCalled();
  });
});
