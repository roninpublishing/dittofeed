import { and, eq, notInArray, or, sql } from "drizzle-orm";

import { db } from "../db";
import { newsletter, newsletterSend, publisher } from "../db/publisherSchema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { recordPublisherAudit } from "../publisherAudit";

export const FAIRNESS_DEFAULT_PRIORITY = 50;

export interface FairnessSettings {
  enabled: boolean;
  share: number;
  priority: number;
}

export interface FairnessOverride {
  enabled: boolean | null;
  share: number | null;
  priority: number | null;
}

function fail(code: string, status = 400): never {
  throw new NewsletterInfrastructureError(status, code);
}

function checkShare(value: number | null) {
  if (value !== null && (!Number.isInteger(value) || value < 1 || value > 100))
    fail("invalid_fairness_share");
}
function checkPriority(value: number | null) {
  if (value !== null && (!Number.isInteger(value) || value < 0 || value > 100))
    fail("invalid_fairness_priority");
}

export function mergeFairness(
  base: FairnessSettings,
  override: FairnessOverride | null,
): FairnessSettings {
  return {
    enabled: override?.enabled ?? base.enabled,
    share: override?.share ?? base.share,
    priority: override?.priority ?? base.priority,
  };
}

// fairness settings
export async function getFairnessSettings(input: {
  publisherId: string;
  newsletterId?: string | null;
}) {
  const [parent] = await db()
    .select({
      enabled: publisher.fairnessEnabled,
      share: publisher.fairnessShare,
      priority: publisher.fairnessPriority,
    })
    .from(publisher)
    .where(eq(publisher.workspaceId, input.publisherId));
  if (!parent) fail("publisher_not_found", 404);
  if (!input.newsletterId)
    return { publisher: parent, newsletter: null, effective: parent };
  const [child] = await db()
    .select({
      enabled: newsletter.fairnessEnabled,
      share: newsletter.fairnessShare,
      priority: newsletter.fairnessPriority,
    })
    .from(newsletter)
    .where(
      and(
        eq(newsletter.workspaceId, input.newsletterId),
        eq(newsletter.publisherId, input.publisherId),
      ),
    );
  if (!child) fail("newsletter_not_found", 404);
  return {
    publisher: parent,
    newsletter: child,
    effective: mergeFairness(parent, child),
  };
}

export async function putFairnessSettings(input: {
  publisherId: string;
  newsletterId?: string | null;
  enabled: boolean | null;
  share: number | null;
  priority: number | null;
  actor: string;
}) {
  checkShare(input.share);
  checkPriority(input.priority);
  if (
    !input.newsletterId &&
    (input.enabled === null || input.share === null || input.priority === null)
  )
    fail("workspace_fairness_requires_values");
  return db().transaction(async (tx) => {
    const [parent] = await tx
      .select({ id: publisher.workspaceId })
      .from(publisher)
      .where(eq(publisher.workspaceId, input.publisherId))
      .for("update");
    if (!parent) fail("publisher_not_found", 404);
    const next = {
      enabled: input.enabled,
      share: input.share,
      priority: input.priority,
    };
    let previous: FairnessOverride | FairnessSettings | undefined;
    if (input.newsletterId) {
      [previous] = await tx
        .select({
          enabled: newsletter.fairnessEnabled,
          share: newsletter.fairnessShare,
          priority: newsletter.fairnessPriority,
        })
        .from(newsletter)
        .where(
          and(
            eq(newsletter.workspaceId, input.newsletterId),
            eq(newsletter.publisherId, input.publisherId),
          ),
        )
        .for("update");
      if (!previous) fail("newsletter_not_found", 404);
      if (JSON.stringify(previous) === JSON.stringify(next))
        return { ...next, changed: false };
      await tx
        .update(newsletter)
        .set({
          fairnessEnabled: next.enabled,
          fairnessShare: next.share,
          fairnessPriority: next.priority,
        })
        .where(eq(newsletter.workspaceId, input.newsletterId));
    } else {
      [previous] = await tx
        .select({
          enabled: publisher.fairnessEnabled,
          share: publisher.fairnessShare,
          priority: publisher.fairnessPriority,
        })
        .from(publisher)
        .where(eq(publisher.workspaceId, input.publisherId));
      if (JSON.stringify(previous) === JSON.stringify(next))
        return { ...next, changed: false };
      await tx
        .update(publisher)
        .set({
          fairnessEnabled: next.enabled ?? undefined,
          fairnessShare: next.share ?? undefined,
          fairnessPriority: next.priority ?? undefined,
        })
        .where(eq(publisher.workspaceId, input.publisherId));
    }
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      newsletterId: input.newsletterId ?? null,
      actor: input.actor,
      action: "routing.fairness.update",
      targetType: input.newsletterId
        ? "newsletter_fairness_settings"
        : "publisher_fairness_settings",
      targetId: input.newsletterId ?? input.publisherId,
      previous: { ...previous },
      next,
    });
    return { ...next, changed: true };
  });
}

// effective fairness
export async function effectiveFairness(
  publisherId: string,
  newsletterId: string,
): Promise<FairnessSettings> {
  const [row] = await db()
    .select({
      publisherEnabled: publisher.fairnessEnabled,
      publisherShare: publisher.fairnessShare,
      publisherPriority: publisher.fairnessPriority,
      enabled: newsletter.fairnessEnabled,
      share: newsletter.fairnessShare,
      priority: newsletter.fairnessPriority,
    })
    .from(newsletter)
    .innerJoin(publisher, eq(publisher.workspaceId, newsletter.publisherId))
    .where(
      and(
        eq(newsletter.workspaceId, newsletterId),
        eq(newsletter.publisherId, publisherId),
      ),
    );
  if (!row)
    return { enabled: false, share: 100, priority: FAIRNESS_DEFAULT_PRIORITY };
  return mergeFairness(
    {
      enabled: row.publisherEnabled,
      share: row.publisherShare,
      priority: row.publisherPriority,
    },
    { enabled: row.enabled, share: row.share, priority: row.priority },
  );
}

// claim order
export async function listDueSendIds(limit: number): Promise<string[]> {
  const due = and(
    eq(newsletterSend.state, "queued"),
    sql`${newsletterSend.nextAttemptAt} <= now()`,
  );
  const fair = await db()
    .selectDistinct({ id: newsletter.publisherId })
    .from(newsletter)
    .innerJoin(publisher, eq(publisher.workspaceId, newsletter.publisherId))
    .where(
      or(
        eq(publisher.fairnessEnabled, true),
        eq(newsletter.fairnessEnabled, true),
      ),
    );
  const fairIds = fair.map((row) => row.id);
  const open = await db()
    .select({ id: newsletterSend.id })
    .from(newsletterSend)
    .where(
      fairIds.length
        ? and(due, notInArray(newsletterSend.publisherId, fairIds))
        : due,
    )
    .orderBy(newsletterSend.nextAttemptAt)
    .limit(limit);
  const ids = open.map((row) => row.id);
  for (const publisherId of fairIds) {
    // eslint-disable-next-line no-await-in-loop
    const ordered = await db()
      .select({ id: newsletterSend.id })
      .from(newsletterSend)
      .innerJoin(
        newsletter,
        eq(newsletter.workspaceId, newsletterSend.workspaceId),
      )
      .innerJoin(publisher, eq(publisher.workspaceId, newsletter.publisherId))
      .where(and(due, eq(newsletterSend.publisherId, publisherId)))
      .orderBy(
        sql`case when coalesce(${newsletter.fairnessEnabled}, ${publisher.fairnessEnabled}) then coalesce(${newsletter.fairnessPriority}, ${publisher.fairnessPriority}) else ${FAIRNESS_DEFAULT_PRIORITY} end`,
        newsletterSend.nextAttemptAt,
      )
      .limit(limit);
    ids.push(...ordered.map((row) => row.id));
  }
  return ids;
}
