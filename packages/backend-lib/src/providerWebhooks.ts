import { and, eq, ne } from "drizzle-orm";

import { db } from "./db";
import {
  providerWebhookRegistration,
  ProviderWritesSource,
  publisherSendgridAccount,
  WebhookMode,
  WebhookSyncState,
} from "./db/publisherSchema";
import logger from "./logger";
import { inspectSendgridAccount } from "./newsletterInfrastructure";
import { NewsletterInfrastructureError } from "./newsletterSendgrid";
import {
  authorizeProviderChange,
  ProviderChangeCaller,
} from "./providerChange";
import {
  loadTruck,
  registeredWebhookIds,
  sha256,
  withProviderLock,
} from "./providerSettings";
import { recordPublisherAudit } from "./publisherAudit";
import { sendingAdapterFor } from "./sendingAdapters/registry";
import { WebhookPlan } from "./sendingAdapters/types";

function fail(code: string, status = 409): never {
  throw new NewsletterInfrastructureError(status, code);
}

interface WriteState {
  allowProviderWrites: boolean;
  providerWritesSource: ProviderWritesSource | null;
}

// provider-writes effect of a mode change
function writesAfter(mode: WebhookMode, current: WriteState): WriteState {
  if (mode === "automatic")
    return current.allowProviderWrites
      ? current
      : { allowProviderWrites: true, providerWritesSource: "webhook_mode" };
  return current.providerWritesSource === "webhook_mode"
    ? { allowProviderWrites: false, providerWritesSource: null }
    : current;
}

const stateOf = ({
  allowProviderWrites,
  providerWritesSource,
}: WriteState): WriteState => ({ allowProviderWrites, providerWritesSource });

function planBlocked(plan: WebhookPlan | null): boolean {
  return !!plan && plan.preconditions.some((row) => !row.ok);
}

// what a mode change would do
export async function planWebhookMode(input: {
  publisherId: string;
  accountId: string;
  mode: WebhookMode;
}) {
  const truck = await loadTruck(input.publisherId, input.accountId);
  const { account } = truck;
  const current: WriteState = stateOf(account);
  const next = writesAfter(input.mode, current);
  let webhooks: WebhookPlan | null = null;
  if (input.mode === "automatic" && account.webhookMode !== "automatic") {
    webhooks = await sendingAdapterFor(account.provider).settings.webhooks.plan(
      truck,
      await registeredWebhookIds(account.id),
    );
  }
  const body = {
    accountId: account.id,
    provider: account.provider,
    from: account.webhookMode,
    to: input.mode,
    unchanged: account.webhookMode === input.mode,
    providerWrites: {
      from: current.allowProviderWrites,
      to: next.allowProviderWrites,
      source: next.providerWritesSource,
    },
    scopes: webhooks?.scopes ?? [],
    actions:
      webhooks?.actions.map((action) => ({
        kind: action.kind,
        scope: action.scope,
        events: action.events.length,
      })) ?? [],
    untouched: webhooks?.untouched.length ?? 0,
    preconditions: webhooks?.preconditions ?? [],
    blocked: planBlocked(webhooks),
  };
  return {
    ...body,
    planHash: sha256({
      ...body,
      revision: account.revision,
      current,
      actions: webhooks?.actions ?? [],
    }),
  };
}

async function writeSyncState(
  accountId: string,
  state: WebhookSyncState,
): Promise<void> {
  await db()
    .update(publisherSendgridAccount)
    .set({ webhookSync: state })
    .where(eq(publisherSendgridAccount.id, accountId));
}

// one durable provider step at a time, audited before and after
export async function syncAccountWebhooks(input: {
  publisherId: string;
  accountId: string;
  actor: string;
}): Promise<WebhookSyncState | null> {
  const first = await loadTruck(input.publisherId, input.accountId);
  return withProviderLock(first.connection.id, async () => {
    const truck = await loadTruck(input.publisherId, input.accountId);
    const { account } = truck;
    if (account.webhookMode !== "automatic" || !account.allowProviderWrites)
      return null;
    const at = new Date().toISOString();
    const adapter = sendingAdapterFor(account.provider);
    const target = {
      publisherId: input.publisherId,
      actor: input.actor,
      targetType: "provider_webhook_sync",
      targetId: account.id,
    };
    let state: WebhookSyncState;
    try {
      const plan = await adapter.settings.webhooks.plan(
        truck,
        await registeredWebhookIds(account.id),
      );
      const missing = plan.preconditions.find((row) => !row.ok);
      if (missing) {
        state = { state: "failed", at, code: missing.code };
      } else {
        let applied = 0;
        let code: string | undefined;
        for (const action of plan.actions) {
          // eslint-disable-next-line no-await-in-loop
          await db().transaction((tx) =>
            recordPublisherAudit(tx, {
              ...target,
              action: "webhook_mode.sync",
              previous: { scope: action.scope, kind: action.kind },
              next: { status: "started", events: action.events.length },
            }),
          );
          try {
            // eslint-disable-next-line no-await-in-loop
            const result = await adapter.settings.webhooks.apply(
              // the gate is read again right before the call
              // eslint-disable-next-line no-await-in-loop
              await loadTruck(input.publisherId, input.accountId),
              action,
              async (objectId) => {
                await db()
                  .insert(providerWebhookRegistration)
                  .values({
                    accountId: account.id,
                    providerObjectId: objectId,
                    scopeKey: action.scope,
                    events: action.events,
                    lastSeenAt: new Date(),
                  })
                  .onConflictDoNothing();
              },
            );
            applied += 1;
            // eslint-disable-next-line no-await-in-loop
            await db().transaction((tx) =>
              recordPublisherAudit(tx, {
                ...target,
                action: "webhook_mode.sync",
                previous: { scope: action.scope, kind: action.kind },
                next: { status: "applied", objectId: result.objectId },
              }),
            );
          } catch (error) {
            const failure =
              error instanceof NewsletterInfrastructureError
                ? error.code
                : "webhook_sync_failed";
            code = failure;
            // eslint-disable-next-line no-await-in-loop
            await db().transaction((tx) =>
              recordPublisherAudit(tx, {
                ...target,
                action: "webhook_mode.sync",
                previous: { scope: action.scope, kind: action.kind },
                next: { status: "failed", code: failure },
              }),
            );
            break;
          }
        }
        if (
          !code &&
          plan.scopes.some((row) => row.state === "foreign_incomplete")
        )
          code = "foreign_webhook_incomplete";
        if (!code && plan.scopes.some((row) => row.state === "unverifiable"))
          code = "webhook_unverifiable";
        state = code
          ? { state: "failed", at, code, actions: applied }
          : { state: "ok", at, actions: applied };
        if (applied > 0) {
          try {
            await inspectSendgridAccount({
              publisherId: input.publisherId,
              accountId: account.id,
            });
          } catch (error) {
            logger().warn(
              { err: error, accountId: account.id },
              "inspection after webhook sync failed",
            );
          }
        }
      }
    } catch (error) {
      state = {
        state: "failed",
        at,
        code:
          error instanceof NewsletterInfrastructureError
            ? error.code
            : "webhook_sync_failed",
      };
    }
    const previous = account.webhookSync;
    if (
      !previous ||
      previous.state !== state.state ||
      previous.code !== state.code ||
      (state.actions ?? 0) > 0
    )
      await writeSyncState(account.id, state);
    return state;
  });
}

// manual or automatic, with the provider-writes effect in one transaction
export async function setWebhookMode(input: {
  publisherId: string;
  accountId: string;
  mode: WebhookMode;
  planHash: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  const plan = await planWebhookMode(input);
  if (plan.unchanged) fail("webhook_mode_unchanged");
  if (plan.blocked) fail("webhook_mode_preconditions_failed");
  if (plan.planHash !== input.planHash) fail("plan_stale");
  const changed = await db().transaction(async (tx) => {
    const [account] = await tx
      .select()
      .from(publisherSendgridAccount)
      .where(
        and(
          eq(publisherSendgridAccount.id, input.accountId),
          eq(publisherSendgridAccount.publisherId, input.publisherId),
        ),
      )
      .for("update");
    if (!account) return fail("esp_account_not_found", 404);
    if (account.webhookMode === input.mode) fail("webhook_mode_unchanged");
    const current = stateOf(account);
    const next = writesAfter(input.mode, current);
    // the locked row must still match the confirmed plan
    if (
      account.webhookMode !== plan.from ||
      next.allowProviderWrites !== plan.providerWrites.to ||
      next.providerWritesSource !== plan.providerWrites.source
    )
      fail("plan_stale");
    const at = new Date();
    await tx
      .update(publisherSendgridAccount)
      .set({
        webhookMode: input.mode,
        webhookModeChangedAt: at,
        webhookModeChangedBy: input.caller.actor,
        ...next,
        webhookSync: null,
        updatedAt: at,
      })
      .where(eq(publisherSendgridAccount.id, account.id));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      action: `webhook_mode.${input.mode}`,
      targetType: "esp_account",
      targetId: account.id,
      previous: { webhookMode: account.webhookMode, ...current },
      next: { webhookMode: input.mode, ...next, actorRole: role },
    });
    return { webhookMode: input.mode, ...next };
  });
  // provider work only after the mode and the flag are committed
  const sync =
    input.mode === "automatic"
      ? await syncAccountWebhooks({
          publisherId: input.publisherId,
          accountId: input.accountId,
          actor: input.caller.actor,
        })
      : null;
  return { accountId: input.accountId, ...changed, sync };
}

// global cron step
export async function reconcileProviderWebhooks(): Promise<{
  checked: number;
  failed: number;
}> {
  const accounts = await db()
    .select({
      id: publisherSendgridAccount.id,
      publisherId: publisherSendgridAccount.publisherId,
    })
    .from(publisherSendgridAccount)
    .where(
      and(
        eq(publisherSendgridAccount.webhookMode, "automatic"),
        eq(publisherSendgridAccount.allowProviderWrites, true),
        ne(publisherSendgridAccount.operatorState, "retired"),
      ),
    );
  const result = { checked: 0, failed: 0 };
  for (const account of accounts) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const state = await syncAccountWebhooks({
        publisherId: account.publisherId,
        accountId: account.id,
        actor: "automatic",
      });
      result.checked += 1;
      if (state?.state === "failed") result.failed += 1;
    } catch (error) {
      result.failed += 1;
      logger().error(
        { err: error, accountId: account.id },
        "provider webhook sync failed",
      );
    }
  }
  return result;
}
