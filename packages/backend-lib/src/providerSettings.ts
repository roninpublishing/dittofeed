import { createHash } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { stableJsonStringify } from "isomorphic-lib/src/equality";

import { db } from "./db";
import {
  providerWebhookRegistration,
  publisher,
  publisherSendgridAccount,
  sendingConnection,
} from "./db/publisherSchema";
import { NewsletterInfrastructureError } from "./newsletterSendgrid";
import {
  authorizeProviderChange,
  canChangeProvider,
  ProviderChangeCaller,
} from "./providerChange";
import { recordPublisherAudit } from "./publisherAudit";
import { sendingAdapterFor } from "./sendingAdapters/registry";
import {
  SendingTruck,
  SettingScalar,
  SettingsGroupView,
  SettingsMutation,
} from "./sendingAdapters/types";

export interface SettingChangeInput {
  group: string;
  item: string;
  field: string;
  value: boolean;
}

export interface PlannedSettingChange {
  group: string;
  item: string;
  itemLabel: string;
  field: string;
  from: SettingScalar;
  to: boolean;
}

function fail(code: string, status = 409): never {
  throw new NewsletterInfrastructureError(status, code);
}

export const sha256 = (value: unknown) =>
  createHash("sha256").update(stableJsonStringify(value)).digest("hex");

export async function loadTruck(
  publisherId: string,
  accountId: string,
): Promise<SendingTruck> {
  const [account] = await db()
    .select()
    .from(publisherSendgridAccount)
    .where(
      and(
        eq(publisherSendgridAccount.id, accountId),
        eq(publisherSendgridAccount.publisherId, publisherId),
      ),
    );
  if (!account) return fail("esp_account_not_found", 404);
  const [connection] = await db()
    .select()
    .from(sendingConnection)
    .where(eq(sendingConnection.accountId, account.id));
  if (!connection) return fail("account_connection_required");
  return { account, connection };
}

// same key as the SendGrid reconcilers, for any provider
export async function withProviderLock<T>(
  connectionId: string,
  action: () => Promise<T>,
): Promise<T> {
  return db().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`newsletter-provider:${connectionId}`}, 0))`,
    );
    return action();
  });
}

export async function registeredWebhookIds(
  accountId: string,
): Promise<Set<string>> {
  const rows = await db()
    .select({ id: providerWebhookRegistration.providerObjectId })
    .from(providerWebhookRegistration)
    .where(eq(providerWebhookRegistration.accountId, accountId));
  return new Set(rows.map((row) => row.id));
}

// current account-wide settings straight from the provider
export async function getProviderSettings(input: {
  publisherId: string;
  accountId: string;
  caller: ProviderChangeCaller;
}) {
  const truck = await loadTruck(input.publisherId, input.accountId);
  const { account } = truck;
  const adapter = sendingAdapterFor(account.provider);
  const [groups, allowed, managerRow] = await Promise.all([
    adapter.settings.read(truck),
    canChangeProvider(input.publisherId, input.caller),
    db()
      .select({ allowed: publisher.managerProviderWrites })
      .from(publisher)
      .where(eq(publisher.workspaceId, input.publisherId)),
  ]);
  let webhooks: {
    scopes: unknown[];
    untouched: number;
    preconditions: { code: string; ok: boolean }[];
    error?: string;
  };
  try {
    const plan = await adapter.settings.webhooks.plan(
      truck,
      await registeredWebhookIds(account.id),
    );
    webhooks = {
      scopes: plan.scopes,
      untouched: plan.untouched.length,
      preconditions: plan.preconditions,
    };
  } catch (error) {
    webhooks = {
      scopes: [],
      untouched: 0,
      preconditions: [],
      error:
        error instanceof NewsletterInfrastructureError
          ? error.code
          : "provider_settings_unavailable",
    };
  }
  return {
    accountId: account.id,
    provider: account.provider,
    readAt: new Date().toISOString(),
    access: {
      allowProviderWrites: account.allowProviderWrites,
      providerWritesSource: account.providerWritesSource,
      webhookMode: account.webhookMode,
      webhookSync: account.webhookSync,
      managerProviderWrites: managerRow[0]?.allowed ?? true,
      canChange: allowed,
    },
    groups,
    webhooks,
  };
}

function mutationsOf(planned: PlannedSettingChange[]): SettingsMutation[] {
  const grouped = new Map<string, SettingsMutation>();
  for (const change of planned) {
    const key = `${change.group}\u0000${change.item}`;
    const mutation = grouped.get(key) ?? {
      group: change.group,
      item: change.item,
      changes: {},
    };
    mutation.changes[change.field] = change.to;
    grouped.set(key, mutation);
  }
  return [...grouped.values()];
}

function evaluate(
  groups: SettingsGroupView[],
  changes: SettingChangeInput[],
): PlannedSettingChange[] {
  const seen = new Set<string>();
  const planned: PlannedSettingChange[] = [];
  for (const change of changes) {
    const id = [change.group, change.item, change.field].join("\u0000");
    if (seen.has(id)) fail("duplicate_setting_change", 400);
    seen.add(id);
    const group = groups.find((row) => row.key === change.group);
    if (!group) fail("unknown_setting_group", 400);
    if (group.error) fail("setting_group_unavailable");
    const item = group.items.find((row) => row.key === change.item);
    if (!item) fail("unknown_setting_item", 400);
    // read-only values (DMARC, inbound routing) are never writable
    if (item.readOnly || !item.writable.includes(change.field))
      fail("setting_not_writable", 400);
    const from = item.values[change.field] ?? null;
    if (from === change.value) continue;
    planned.push({
      group: change.group,
      item: change.item,
      itemLabel: item.label,
      field: change.field,
      from,
      to: change.value,
    });
  }
  return planned.sort((a, b) =>
    [a.group, a.item, a.field]
      .join("\u0000")
      .localeCompare([b.group, b.item, b.field].join("\u0000")),
  );
}

async function buildPlan(truck: SendingTruck, changes: SettingChangeInput[]) {
  const adapter = sendingAdapterFor(truck.account.provider);
  const groups = await adapter.settings.read(truck);
  const planned = evaluate(groups, changes);
  const warnings = [
    ...new Set(
      groups
        .filter((group) => planned.some((change) => change.group === group.key))
        .flatMap((group) => group.warnings),
    ),
  ];
  return {
    mutations: planned,
    warnings,
    planHash: sha256({
      accountId: truck.account.id,
      revision: truck.account.revision,
      provider: truck.account.provider,
      mutations: planned.map(({ group, item, field, from, to }) => ({
        group,
        item,
        field,
        from,
        to,
      })),
    }),
  };
}

// no mutation
export async function planProviderSettings(input: {
  publisherId: string;
  accountId: string;
  changes: SettingChangeInput[];
}) {
  const truck = await loadTruck(input.publisherId, input.accountId);
  const plan = await buildPlan(truck, input.changes);
  return {
    accountId: truck.account.id,
    provider: truck.account.provider,
    providerWrites: truck.account.allowProviderWrites,
    ...plan,
  };
}

const auditBase = (
  publisherId: string,
  actor: string,
  accountId: string,
  action: string,
) => ({
  publisherId,
  actor,
  action,
  targetType: "provider_account_settings",
  targetId: accountId,
});

// gated provider write: audit before the call, result after
export async function applyProviderSettings(input: {
  publisherId: string;
  accountId: string;
  changes: SettingChangeInput[];
  planHash: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  const first = await loadTruck(input.publisherId, input.accountId);
  if (!first.account.allowProviderWrites) fail("provider_writes_disabled");
  return withProviderLock(first.connection.id, async () => {
    const truck = await loadTruck(input.publisherId, input.accountId);
    if (!truck.account.allowProviderWrites) fail("provider_writes_disabled");
    const plan = await buildPlan(truck, input.changes);
    if (plan.planHash !== input.planHash) fail("plan_stale");
    if (!plan.mutations.length) fail("no_changes", 400);
    const base = auditBase(
      input.publisherId,
      input.caller.actor,
      truck.account.id,
      "provider.settings_apply",
    );
    await db().transaction((tx) =>
      recordPublisherAudit(tx, {
        ...base,
        previous: {
          provider: truck.account.provider,
          changes: plan.mutations.map(({ group, item, field, from }) => ({
            group,
            item,
            field,
            value: from,
          })),
        },
        next: {
          status: "started",
          planHash: plan.planHash,
          actorRole: role,
          changes: plan.mutations.map(({ group, item, field, to }) => ({
            group,
            item,
            field,
            value: to,
          })),
        },
      }),
    );
    const adapter = sendingAdapterFor(truck.account.provider);
    let applied = 0;
    const done: PlannedSettingChange[] = [];
    try {
      for (const mutation of mutationsOf(plan.mutations)) {
        // the gate is read again right before each provider call
        // eslint-disable-next-line no-await-in-loop
        const fresh = await loadTruck(input.publisherId, input.accountId);
        // eslint-disable-next-line no-await-in-loop
        await adapter.settings.write(fresh, mutation);
        const count = plan.mutations.filter(
          (change) =>
            change.group === mutation.group && change.item === mutation.item,
        );
        applied += count.length;
        done.push(...count);
      }
    } catch (error) {
      const code =
        error instanceof NewsletterInfrastructureError
          ? error.code
          : "provider_settings_failed";
      await db().transaction((tx) =>
        recordPublisherAudit(tx, {
          ...base,
          action: "provider.settings_result",
          previous: null,
          next: {
            status: "failed",
            code,
            planHash: plan.planHash,
            applied,
            requested: plan.mutations.length,
          },
        }),
      );
      throw error instanceof NewsletterInfrastructureError
        ? error
        : new NewsletterInfrastructureError(502, "provider_settings_failed");
    }
    await db().transaction((tx) =>
      recordPublisherAudit(tx, {
        ...base,
        action: "provider.settings_result",
        previous: null,
        next: {
          status: "applied",
          planHash: plan.planHash,
          applied,
          requested: plan.mutations.length,
        },
      }),
    );
    return {
      accountId: truck.account.id,
      status: "applied" as const,
      applied: done,
    };
  });
}
