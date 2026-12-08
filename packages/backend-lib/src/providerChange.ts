import { and, eq } from "drizzle-orm";

import { db } from "./db";
import { publisher, publisherSendgridAccount } from "./db/publisherSchema";
import { NewsletterInfrastructureError } from "./newsletterSendgrid";
import { recordPublisherAudit } from "./publisherAudit";

export type ProviderChangeRole = "Admin" | "WorkspaceManager";

// caller as resolved by the transport layer
export interface ProviderChangeCaller {
  actor: string;
  // false for a legacy administrator key or an unauthenticated caller
  hasMember: boolean;
  viaKey: boolean;
  roles: string[];
}

function forbidden(code: string): never {
  throw new NewsletterInfrastructureError(403, code);
}

async function managerAllowed(publisherId: string): Promise<boolean> {
  const [row] = await db()
    .select({ allowed: publisher.managerProviderWrites })
    .from(publisher)
    .where(eq(publisher.workspaceId, publisherId));
  if (!row) throw new NewsletterInfrastructureError(404, "publisher_not_found");
  return row.allowed;
}

// evaluated on every call, never cached
export async function authorizeProviderChange(
  publisherId: string,
  caller: ProviderChangeCaller,
  options: { adminOnly?: boolean } = {},
): Promise<ProviderChangeRole> {
  if (!caller.hasMember)
    forbidden(
      caller.viaKey ? "legacy_key_refused" : "provider_change_forbidden",
    );
  if (caller.roles.includes("Admin")) return "Admin";
  if (!caller.roles.includes("WorkspaceManager"))
    return forbidden("provider_change_forbidden");
  if (options.adminOnly) return forbidden("admin_required");
  if (!(await managerAllowed(publisherId)))
    return forbidden("manager_provider_changes_disabled");
  return "WorkspaceManager";
}

// non-throwing form for read responses
export async function canChangeProvider(
  publisherId: string,
  caller: ProviderChangeCaller,
  options: { adminOnly?: boolean } = {},
): Promise<boolean> {
  try {
    await authorizeProviderChange(publisherId, caller, options);
    return true;
  } catch (error) {
    if (
      error instanceof NewsletterInfrastructureError &&
      error.statusCode === 403
    )
      return false;
    throw error;
  }
}

export async function getPublisherSettings(
  publisherId: string,
  caller: ProviderChangeCaller,
) {
  return {
    managerProviderWrites: await managerAllowed(publisherId),
    canChangeProvider: await canChangeProvider(publisherId, caller),
    canChangePermission: await canChangeProvider(publisherId, caller, {
      adminOnly: true,
    }),
  };
}

// Admin only
export async function setManagerProviderWrites(input: {
  publisherId: string;
  enabled: boolean;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller, {
    adminOnly: true,
  });
  return db().transaction(async (tx) => {
    const [current] = await tx
      .select({ allowed: publisher.managerProviderWrites })
      .from(publisher)
      .where(eq(publisher.workspaceId, input.publisherId))
      .for("update");
    if (!current)
      throw new NewsletterInfrastructureError(404, "publisher_not_found");
    if (current.allowed === input.enabled)
      return { managerProviderWrites: current.allowed, changed: false };
    await tx
      .update(publisher)
      .set({ managerProviderWrites: input.enabled })
      .where(eq(publisher.workspaceId, input.publisherId));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      action: "publisher.manager_provider_writes",
      targetType: "publisher_settings",
      targetId: input.publisherId,
      previous: { managerProviderWrites: current.allowed },
      next: { managerProviderWrites: input.enabled, actorRole: role },
    });
    return { managerProviderWrites: input.enabled, changed: true };
  });
}

// per-account provider write gate
export async function setProviderWrites(input: {
  publisherId: string;
  accountId: string;
  enabled: boolean;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  return db().transaction(async (tx) => {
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
    if (!account)
      throw new NewsletterInfrastructureError(404, "esp_account_not_found");
    const previous = {
      allowProviderWrites: account.allowProviderWrites,
      providerWritesSource: account.providerWritesSource,
    };
    if (!input.enabled && account.webhookMode === "automatic")
      throw new NewsletterInfrastructureError(409, "webhook_mode_automatic");
    // an explicit enable always takes over from the webhook mode
    const next = input.enabled
      ? {
          allowProviderWrites: true,
          providerWritesSource:
            account.allowProviderWrites &&
            account.providerWritesSource !== "webhook_mode"
              ? account.providerWritesSource
              : ("operator" as const),
        }
      : { allowProviderWrites: false, providerWritesSource: null };
    if (
      next.allowProviderWrites === previous.allowProviderWrites &&
      next.providerWritesSource === previous.providerWritesSource
    )
      return { ...previous, changed: false };
    await tx
      .update(publisherSendgridAccount)
      .set({ ...next, updatedAt: new Date() })
      .where(eq(publisherSendgridAccount.id, account.id));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      action: "provider.writes",
      targetType: "esp_account",
      targetId: account.id,
      previous,
      next: { ...next, actorRole: role },
    });
    return { ...next, changed: true };
  });
}
