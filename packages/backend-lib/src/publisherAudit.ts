import { and, desc, eq, sql } from "drizzle-orm";

import { Db, db } from "./db";
import { publisherAuditEvent } from "./db/publisherSchema";

export type PublisherAuditTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class PublisherAuditError extends Error {
  readonly statusCode: number;

  constructor(message = "Invalid history query", statusCode = 400) {
    super(message);
    this.name = "PublisherAuditError";
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, PublisherAuditError.prototype);
  }
}

export interface PublisherAuditInput {
  publisherId: string;
  newsletterId?: string | null;
  actor: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  previous?: Record<string, unknown> | null;
  next?: Record<string, unknown> | null;
}

// same transaction as the change
export async function recordPublisherAudit(
  tx: PublisherAuditTx,
  event: PublisherAuditInput,
): Promise<void> {
  await tx.insert(publisherAuditEvent).values({
    publisherId: event.publisherId,
    newsletterId: event.newsletterId ?? null,
    actor: event.actor,
    action: event.action,
    targetType: event.targetType,
    targetId: event.targetId ?? null,
    previous: event.previous ?? null,
    next: event.next ?? null,
    createdAt: new Date(),
  });
}

const CURSOR = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([0-9a-f-]{36})$/i;

function parseCursor(before: string) {
  const match = CURSOR.exec(before);
  const at = match?.[1] ? new Date(match[1]) : undefined;
  if (!match?.[2] || !at || Number.isNaN(at.getTime()))
    throw new PublisherAuditError("Invalid history cursor");
  return { at: at.toISOString(), id: match[2] };
}

export async function listPublisherAudit(
  publisherId: string,
  options: {
    newsletterId?: string;
    action?: string;
    before?: string;
    limit?: number;
  } = {},
) {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const cursor = options.before ? parseCursor(options.before) : undefined;
  const rows = await db()
    .select()
    .from(publisherAuditEvent)
    .where(
      and(
        eq(publisherAuditEvent.publisherId, publisherId),
        options.newsletterId
          ? eq(publisherAuditEvent.newsletterId, options.newsletterId)
          : undefined,
        options.action
          ? sql`starts_with(${publisherAuditEvent.action}, ${options.action})`
          : undefined,
        cursor
          ? sql`(${publisherAuditEvent.createdAt}, ${publisherAuditEvent.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(publisherAuditEvent.createdAt), desc(publisherAuditEvent.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({
      id: row.id,
      newsletterId: row.newsletterId,
      actor: row.actor,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      previous: row.previous,
      next: row.next,
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      rows.length > limit && last
        ? `${last.createdAt.toISOString()}|${last.id}`
        : null,
  };
}
