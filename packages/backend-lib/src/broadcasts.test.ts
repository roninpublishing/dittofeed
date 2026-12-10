import { randomUUID } from "crypto";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import { upsertBroadcastV2 } from "./broadcasts";
import { upsertSubscriptionGroup } from "./subscriptionGroups";
import {
  BroadcastV2Config,
  ChannelType,
  SubscriptionGroupType,
  UpsertBroadcastV2ErrorTypeEnum,
  Workspace,
} from "./types";
import { createWorkspace } from "./workspaces";

const alwaysSendConfig: BroadcastV2Config = {
  type: "V2",
  message: { type: ChannelType.Email, alwaysSend: true },
};

describe("upsertBroadcastV2 always send", () => {
  let workspace: Workspace;
  let subscriptionGroupId: string;

  beforeEach(async () => {
    workspace = await createWorkspace({
      name: `broadcasts-${randomUUID()}`,
    }).then(unwrap);
    subscriptionGroupId = (
      await upsertSubscriptionGroup({
        workspaceId: workspace.id,
        name: `group-${randomUUID()}`,
        type: SubscriptionGroupType.OptOut,
        channel: ChannelType.Email,
      }).then(unwrap)
    ).id;
  });

  it("creates without the default subscription group and keeps the flag", async () => {
    const created = unwrap(
      await upsertBroadcastV2({
        workspaceId: workspace.id,
        name: "receipts",
        config: alwaysSendConfig,
      }),
    );
    expect(created.subscriptionGroupId).toBeUndefined();
    expect(created.config).toEqual(alwaysSendConfig);
  });

  it("still defaults the subscription group for a normal broadcast", async () => {
    const created = unwrap(
      await upsertBroadcastV2({
        workspaceId: workspace.id,
        name: "newsletter",
      }),
    );
    expect(created.subscriptionGroupId).toBe(subscriptionGroupId);
  });

  it("rejects always send with a subscription group on create", async () => {
    const result = await upsertBroadcastV2({
      workspaceId: workspace.id,
      name: "conflict",
      subscriptionGroupId,
      config: alwaysSendConfig,
    });
    expect(result.isErr() && result.error.type).toBe(
      UpsertBroadcastV2ErrorTypeEnum.ConstraintViolation,
    );
  });

  it("requires clearing the group when switching an existing broadcast to always send", async () => {
    const created = unwrap(
      await upsertBroadcastV2({
        workspaceId: workspace.id,
        name: "switch",
        subscriptionGroupId,
      }),
    );
    const rejected = await upsertBroadcastV2({
      workspaceId: workspace.id,
      id: created.id,
      config: alwaysSendConfig,
    });
    expect(rejected.isErr() && rejected.error.type).toBe(
      UpsertBroadcastV2ErrorTypeEnum.ConstraintViolation,
    );
    const updated = unwrap(
      await upsertBroadcastV2({
        workspaceId: workspace.id,
        id: created.id,
        config: alwaysSendConfig,
        subscriptionGroupId: null,
      }),
    );
    expect(updated.subscriptionGroupId).toBeUndefined();
    expect(updated.config).toEqual(alwaysSendConfig);
  });

  it("rejects adding a group to an always send broadcast", async () => {
    const created = unwrap(
      await upsertBroadcastV2({
        workspaceId: workspace.id,
        name: "receipts",
        config: alwaysSendConfig,
      }),
    );
    const result = await upsertBroadcastV2({
      workspaceId: workspace.id,
      id: created.id,
      subscriptionGroupId,
    });
    expect(result.isErr() && result.error.type).toBe(
      UpsertBroadcastV2ErrorTypeEnum.ConstraintViolation,
    );
  });
});
