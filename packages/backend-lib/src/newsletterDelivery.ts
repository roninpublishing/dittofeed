import { MailDataRequired } from "@sendgrid/mail";
import { createHash, randomUUID } from "crypto";
import { isIP } from "net";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  isNotNull,
  or,
  sql,
} from "drizzle-orm";
import { SourceType } from "isomorphic-lib/src/constants";
import { err, ok } from "neverthrow";
import addressparser from "nodemailer/lib/addressparser";
import { v5 as uuidv5 } from "uuid";

import { submitBatch } from "./apps/batch";
import config from "./config";
import { db, Db } from "./db";
import { broadcast, journey, workspace } from "./db/schema";
import {
  publisher,
  newsletter,
  publisherSendgridAccount,
  sendingConnection,
  publisherSuppression,
  newsletterSend,
  newsletterSendAttempt,
  newsletterSuppression,
  newsletterWebhookReceipt,
  newsletterErasure,
} from "./db/publisherSchema";
import logger from "./logger";
import { sendgridEventToDF } from "./destinations/sendgrid";
import {
  NewsletterInfrastructureError,
  resolveSendRoute,
  requireAccount,
  verifyPinnedNewsletterSelection,
} from "./newsletterInfrastructure";
import { decrypt, encrypt } from "./secrets";
import { OPEN_TRACKING_PIXEL_PATH, prepareEmailOpenTracking } from "./messaging/openTracking";
import { recordPublisherAudit } from "./publisherAudit";
import { DEVELOPMENT_PIXEL_ERASURE_LOCK, eraseDevelopmentPixelEvents } from "./messaging/developmentOpenTracking";
import {
  newsletterContactHash,
  upsertNewsletterConsent,
} from "./newsletterSubscriptions";
import {
  buildSubscriptionChangeEventInner,
  getSubscriptionGroupsWithAssignments,
  getSubscriptionGroupDetails,
  inSubscriptionGroup,
} from "./subscriptionGroups";
import {
  BackendMessageSendResult,
  BadWorkspaceConfigurationType,
  ChannelType,
  EspSelection,
  EmailProviderType,
  EventType,
  InternalEventType,
  MessageTags,
  SendgridEvent,
  SubscriptionChange,
} from "./types";
import { sendingAdapterFor } from "./sendingAdapters/registry";
import { releaseCharges, reserveCapacity, windowStart } from "./sendingAdapters/capacity";
import {
  acceptedTemplate,
  acceptedVariant,
  isEnvelopeV2,
  neutralMessage,
  normalizeEnvelope,
} from "./sendingAdapters/envelope";
import { attemptOutcome, submitOutcomeUpdate } from "./sendingAdapters/outcome";
import { sendgridAdapter } from "./sendingAdapters/sendgrid";
import {
  AcceptedMessage,
  EnvelopeV2,
  NeutralMessage,
  StoredEnvelope,
  SubmitOutcome,
  WebhookSignatureInput,
} from "./sendingAdapters/types";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Send = typeof newsletterSend.$inferSelect;
type Envelope = StoredEnvelope;
type SuppressionReason =
  | "complaint"
  | "publisher_optout"
  | "manual"
  | "invalid_mailbox";

export class NewsletterDeliveryError extends Error {
  readonly statusCode: number;
  constructor(message = "Newsletter delivery unavailable", statusCode = 409) {
    super(message);
    this.name = "NewsletterDeliveryError";
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, NewsletterDeliveryError.prototype);
  }
}
export interface NewsletterEmailContext {
  publisherId: string;
}

export function newsletterMailboxHash(mailbox: string): string {
  return createHash("sha256")
    .update(mailbox.trim().toLowerCase())
    .digest("hex");
}
function unpack<T>(value: NonNullable<Send["encryptedPayload"]>): T {
  const text = decrypt(value);
  if (!text) throw new NewsletterDeliveryError();
  return JSON.parse(text) as T;
}
function singleMailbox(value: MailDataRequired["to"]): string {
  const recipient = Array.isArray(value) && value.length === 1 ? value[0] : value;
  const text = typeof recipient === "string"
    ? recipient
    : recipient && !Array.isArray(recipient) ? recipient.email : undefined;
  if (!text || /[\r\n\0]/.test(text)) throw new NewsletterDeliveryError("Email requires a valid single To recipient");
  const addresses = addressparser(text, { flatten: true });
  const mailbox = addresses.length === 1 ? addresses[0]?.address : undefined;
  if (!mailbox || mailbox.length > 254 || !/^[^\s@<>;,]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(mailbox))
    throw new NewsletterDeliveryError("Email requires a valid single To recipient");
  return mailbox;
}
function requireSingleRecipient(mailData: MailDataRequired, recipients: readonly string[]): void {
  if ((Array.isArray(mailData.cc) ? mailData.cc.length > 0 : !!mailData.cc) ||
      (Array.isArray(mailData.bcc) ? mailData.bcc.length > 0 : !!mailData.bcc) ||
      mailData.personalizations !== undefined || mailData.isMultiple ||
      mailData.templateId !== undefined || mailData.dynamicTemplateData !== undefined ||
      mailData.content !== undefined || mailData.mailSettings?.bcc?.enable ||
      Object.keys(mailData.headers ?? {}).some((key) => /^(to|cc|bcc)$/i.test(key)) ||
      recipients.length !== 1 ||
      singleMailbox(mailData.to).toLowerCase() !== singleMailbox(recipients[0]).toLowerCase())
    throw new NewsletterDeliveryError("Email requires one recipient without CC, BCC or provider personalizations");
  if (typeof mailData.html !== "string")
    throw new NewsletterDeliveryError("Email requires an HTML body for open tracking");
}
function requireNeutralSingleRecipient(mailData: NeutralMessage, recipients: readonly string[]): void {
  if (Object.keys(mailData.headers ?? {}).some((key) => /^(to|cc|bcc)$/i.test(key)) ||
      recipients.length !== 1 ||
      singleMailbox(mailData.to).toLowerCase() !== singleMailbox(recipients[0]).toLowerCase())
    throw new NewsletterDeliveryError("Email requires one recipient without CC, BCC or provider personalizations");
  if (typeof mailData.html !== "string")
    throw new NewsletterDeliveryError("Email requires an HTML body for open tracking");
}
function requireStoredSingleRecipient(envelope: Envelope): void {
  if (isEnvelopeV2(envelope))
    requireNeutralSingleRecipient(envelope.mailData, envelope.recipients);
  else requireSingleRecipient(envelope.mailData, envelope.recipients);
}
function openTrackingReady(row: Send, envelope: Envelope): boolean {
  const settings = config();
  if (!settings.enableOpenTracking || !settings.secretKey ||
      Buffer.from(settings.secretKey, "base64").length !== 32 ||
      !row.openTrackingTokenHash || !row.encryptedOpenTrackingToken || !row.openTrackingOrigin)
    return false;
  try {
    requireStoredSingleRecipient(envelope);
    const plaintext = decrypt(row.encryptedOpenTrackingToken);
    if (!plaintext) return false;
    const token = JSON.parse(plaintext) as { id?: unknown; token?: unknown };
    return token.id === row.id && typeof token.token === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(token.token) &&
      createHash("sha256").update(token.token).digest("hex") === row.openTrackingTokenHash &&
      envelope.mailData.html?.includes(
        `${row.openTrackingOrigin}${OPEN_TRACKING_PIXEL_PATH.replace(":token", token.token)}`,
      ) === true;
  } catch {
    return false;
  }
}
async function barrier(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${workspaceId}, 0))`,
  );
}
async function publisherBarrier(
  tx: Tx,
  publisherId: string,
  shared = false,
): Promise<void> {
  const key = `newsletter-suppression:${publisherId}`;
  await tx.execute(
    shared
      ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`
      : sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
}

/** Only registered newsletters can queue tracked recipient sends. */
export async function getNewsletterEmailContext(
  workspaceId: string,
): Promise<NewsletterEmailContext | null> {
  const [parent] = await db()
    .select()
    .from(publisher)
    .where(eq(publisher.workspaceId, workspaceId))
    .limit(1);
  if (parent)
    throw new NewsletterDeliveryError("Publisher workspaces cannot send email");
  const [child] = await db()
    .select()
    .from(newsletter)
    .where(eq(newsletter.workspaceId, workspaceId))
    .limit(1);
  return child ? { publisherId: child.publisherId } : null;
}

export async function listPublisherSuppressions(
  publisherId: string,
  options: { email?: string; limit?: number; offset?: number } = {},
) {
  const rows = await db()
    .select()
    .from(publisherSuppression)
    .where(
      and(
        eq(publisherSuppression.publisherId, publisherId),
        options.email === undefined
          ? undefined
          : eq(
              publisherSuppression.mailboxHash,
              newsletterMailboxHash(options.email),
            ),
      ),
    )
    .orderBy(publisherSuppression.createdAt, publisherSuppression.id)
    .limit(Math.max(1, Math.min(options.limit ?? 100, 500)))
    .offset(Math.max(0, options.offset ?? 0));
  return rows.map(({ encryptedMailbox, ...row }) => ({
    ...row,
    email: decrypt(encryptedMailbox),
  }));
}
export async function upsertPublisherSuppression(input: {
  publisherId: string;
  email: string;
  reason: SuppressionReason;
  sourceNewsletterId?: string;
  sourceEventId?: string;
}) {
  if (
    !input.email.trim() ||
    !["complaint", "publisher_optout", "manual", "invalid_mailbox"].includes(
      input.reason,
    )
  ) {
    throw new NewsletterDeliveryError("Invalid suppression", 400);
  }
  return db().transaction(async (tx) => {
    await publisherBarrier(tx, input.publisherId);
    if (input.sourceNewsletterId) {
      const [source] = await tx
        .select()
        .from(newsletter)
        .where(
          and(
            eq(newsletter.workspaceId, input.sourceNewsletterId),
            eq(newsletter.publisherId, input.publisherId),
          ),
        )
        .limit(1);
      if (!source)
        throw new NewsletterDeliveryError("Newsletter not found", 404);
    }
    const [row] = await tx
      .insert(publisherSuppression)
      .values({
        publisherId: input.publisherId,
        mailboxHash: newsletterMailboxHash(input.email),
        encryptedMailbox: encrypt(input.email.trim()),
        reason: input.reason,
        sourceNewsletterId: input.sourceNewsletterId,
        sourceEventId: input.sourceEventId,
      })
      .onConflictDoUpdate({
        target: [
          publisherSuppression.publisherId,
          publisherSuppression.mailboxHash,
          publisherSuppression.reason,
        ],
        set: {
          active: true,
          updatedAt: new Date(),
          encryptedMailbox: encrypt(input.email.trim()),
          sourceNewsletterId: input.sourceNewsletterId,
          sourceEventId: input.sourceEventId,
        },
      })
      .returning();
    if (!row) throw new NewsletterDeliveryError();
    const { encryptedMailbox, ...result } = row;
    return result;
  });
}
export async function deactivatePublisherSuppression(input: {
  publisherId: string;
  suppressionId: string;
}) {
  return db().transaction(async (tx) => {
    await publisherBarrier(tx, input.publisherId);
    const rows = await tx
      .update(publisherSuppression)
      .set({ active: false, updatedAt: new Date() })
      .where(
        and(
          eq(publisherSuppression.publisherId, input.publisherId),
          eq(publisherSuppression.id, input.suppressionId),
        ),
      )
      .returning({ id: publisherSuppression.id });
    if (!rows.length)
      throw new NewsletterDeliveryError("Suppression not found", 404);
    return { id: input.suppressionId, active: false };
  });
}

export { newsletterCapacityLimits } from "./sendingAdapters/capacity";

async function isSuppressed(
  tx: Tx,
  row: Send,
  envelope: Envelope,
): Promise<boolean> {
  const [deleted] = await tx
    .select()
    .from(newsletterErasure)
    .where(
      and(
        eq(newsletterErasure.workspaceId, row.workspaceId),
        eq(
          newsletterErasure.userHash,
          newsletterContactHash(row.workspaceId, row.userId),
        ),
      ),
    )
    .limit(1);
  if (deleted || row.erasedAt) return true;
  const [block] = await tx
    .select()
    .from(publisherSuppression)
    .where(
      and(
        eq(publisherSuppression.publisherId, row.publisherId),
        eq(publisherSuppression.active, true),
        inArray(
          publisherSuppression.mailboxHash,
          envelope.recipients.map(newsletterMailboxHash),
        ),
      ),
    )
    .limit(1);
  if (block) return true;
  const [localBlock] = await tx
    .select()
    .from(newsletterSuppression)
    .where(
      and(
        eq(newsletterSuppression.newsletterId, row.workspaceId),
        eq(newsletterSuppression.active, true),
        or(
          and(
            eq(newsletterSuppression.kind, "contact"),
            eq(
              newsletterSuppression.identityHash,
              newsletterContactHash(row.workspaceId, row.userId),
            ),
          ),
          and(
            eq(newsletterSuppression.kind, "mailbox"),
            inArray(
              newsletterSuppression.identityHash,
              envelope.recipients.map(newsletterMailboxHash),
            ),
          ),
        ),
      ),
    )
    .limit(1);
  return !!localBlock;
}
// negative receipt fence
const NEGATIVE_RECEIPT_DEFERRAL = "Pending negative consent receipt";
const NEGATIVE_RECEIPT_ALERT_ATTEMPTS = 8;

// held receipts
const UNMATCHED_FENCE_HOURS = 1;
const RECEIPT_FAILURE_HOURS = 24;
export const HELD_MAILBOX_AUTOMATIC_ACTOR = "automatic";

function holdingReceipt() {
  return and(
    eq(newsletterWebhookReceipt.negative, true),
    isNull(newsletterWebhookReceipt.processedAt),
    isNull(newsletterWebhookReceipt.resolvedAt),
    or(
      isNotNull(newsletterWebhookReceipt.failedAt),
      isNotNull(newsletterWebhookReceipt.sendId),
      sql`${newsletterWebhookReceipt.receivedAt} > now() - ${sql.raw(String(UNMATCHED_FENCE_HOURS))} * interval '1 hour'`,
    ),
  );
}

async function pendingNegativeReceipt(tx: Tx, row: Send, envelope: Envelope) {
  const [receipt] = await tx
    .select({
      id: newsletterWebhookReceipt.id,
      attempts: newsletterWebhookReceipt.attempts,
      receivedAt: newsletterWebhookReceipt.receivedAt,
    })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .where(
      and(
        eq(sendingConnection.publisherId, row.publisherId),
        holdingReceipt(),
        inArray(
          newsletterWebhookReceipt.mailboxHash,
          envelope.recipients.map(newsletterMailboxHash),
        ),
      ),
    )
    .orderBy(newsletterWebhookReceipt.receivedAt)
    .limit(1);
  return receipt;
}

async function deferForNegativeReceipt(
  tx: Tx,
  sendId: string,
  receipt: { id: string; attempts: number; receivedAt: Date },
): Promise<void> {
  const now = new Date();
  logger().warn(
    {
      sendId,
      receiptId: receipt.id,
      attempts: receipt.attempts,
      ageSeconds: Math.round((now.getTime() - receipt.receivedAt.getTime()) / 1000),
      stuck: receipt.attempts >= NEGATIVE_RECEIPT_ALERT_ATTEMPTS,
    },
    "Newsletter send deferred by pending negative consent receipt",
  );
  await tx
    .update(newsletterSend)
    .set({
      state: "queued",
      error: NEGATIVE_RECEIPT_DEFERRAL,
      nextAttemptAt: new Date(now.getTime() + 60_000),
      updatedAt: now,
    })
    .where(eq(newsletterSend.id, sendId));
}

async function eligible(
  row: Send,
  envelope: Envelope,
): Promise<"ready" | "paused" | "cancelled"> {
  const [child] = await db()
    .select({ newsletter, workspace })
    .from(newsletter)
    .innerJoin(workspace, eq(workspace.id, newsletter.workspaceId))
    .where(eq(newsletter.workspaceId, row.workspaceId))
    .limit(1);
  if (!child || child.workspace.status === "Tombstoned") return "cancelled";
  // pause handling
  let paused =
    child.workspace.status !== "Active" || child.newsletter.status !== "active";
  if (envelope.tags.broadcastId) {
    const [campaign] = await db()
      .select()
      .from(broadcast)
      .where(
        and(
          eq(broadcast.id, envelope.tags.broadcastId),
          eq(broadcast.workspaceId, row.workspaceId),
        ),
      )
      .limit(1);
    if (
      !campaign ||
      campaign.archived ||
      campaign.statusV2 === "Cancelled" ||
      campaign.statusV2 === "Failed"
    )
      return "cancelled";
    if (campaign.statusV2 === "Paused") paused = true;
  }
  if (envelope.tags.journeyId) {
    const [flow] = await db()
      .select()
      .from(journey)
      .where(
        and(
          eq(journey.id, envelope.tags.journeyId),
          eq(journey.workspaceId, row.workspaceId),
        ),
      )
      .limit(1);
    if (!flow || flow.status === "NotStarted") return "cancelled";
    if (flow.status === "Paused") paused = true;
  }
  if (envelope.subscriptionGroupId) {
    const groups = await getSubscriptionGroupsWithAssignments({
      workspaceId: row.workspaceId,
      userIds: [row.userId],
      subscriptionGroupIds: [envelope.subscriptionGroupId],
    });
    if (
      !groups[0] ||
      !inSubscriptionGroup(getSubscriptionGroupDetails(groups[0]))
    )
      return "cancelled";
  }
  return paused ? "paused" : "ready";
}

export interface NewsletterEmailInput {
  workspaceId: string;
  publisherId: string;
  userId: string;
  logicalMessageId: string;
  mailData: MailDataRequired;
  recipients: string[];
  from: string;
  success: AcceptedMessage;
  tags?: MessageTags;
  subscriptionGroupId?: string;
  espSelection?: EspSelection | null;
}

export async function sendNewsletterEmail(input: NewsletterEmailInput): Promise<BackendMessageSendResult> {
  try {
    requireSingleRecipient(input.mailData, input.recipients);
    const mailbox = singleMailbox(input.mailData.to);
    const id = await db().transaction(async (tx) => {
      await barrier(tx, input.workspaceId);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["newsletter-send", input.workspaceId, input.logicalMessageId])}, 0))`,
      );
      const [deleted] = await tx
        .select()
        .from(newsletterErasure)
        .where(
          and(
            eq(newsletterErasure.workspaceId, input.workspaceId),
            eq(
              newsletterErasure.userHash,
              newsletterContactHash(input.workspaceId, input.userId),
            ),
          ),
        )
        .limit(1);
      if (deleted) throw new NewsletterDeliveryError("Contact erased");
      const [prior] = await tx
        .select()
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.workspaceId, input.workspaceId),
            eq(newsletterSend.logicalMessageId, input.logicalMessageId),
          ),
        )
        .limit(1);
      if (prior) {
        if (
          prior.publisherId !== input.publisherId ||
          prior.userId !== input.userId ||
          prior.mailboxHash !== newsletterMailboxHash(mailbox)
        )
          throw new NewsletterDeliveryError("Send identity conflict");
        return prior.id;
      }
      const [publication] = await tx
        .select()
        .from(newsletter)
        .where(
          and(
            eq(newsletter.workspaceId, input.workspaceId),
            eq(newsletter.publisherId, input.publisherId),
          ),
        )
        .limit(1);
      if (!publication)
        throw new NewsletterDeliveryError("Newsletter not found", 404);
      if (input.espSelection === null)
        throw new NewsletterDeliveryError("esp_selection_required");
      // static routability
      const route = await resolveSendRoute({
        publisherId: input.publisherId,
        newsletterId: input.workspaceId,
        pin: input.espSelection,
      });
      const from = (typeof input.mailData.from === "string"
        ? input.mailData.from
        : input.mailData.from.email).trim().toLowerCase();
      const senderDomain = from.slice(from.lastIndexOf("@") + 1).replace(/\.$/, "");
      if (!authorizesSender(route.connection, from))
        throw new NewsletterDeliveryError("no_route_for_sender");
      const sendId = randomUUID();
      const tracking = await prepareEmailOpenTracking({
        sendId,
        workspaceId: input.workspaceId,
        html: input.mailData.html as string,
      }, tx);
      const envelope: EnvelopeV2 = {
        version: 2,
        newsletterSendId: sendId,
        mailData: { ...neutralMessage(input.mailData), html: tracking.html },
        success: acceptedTemplate(input.success),
        tags: {
          ...input.mailData.customArgs,
          ...input.tags,
          workspaceId: input.workspaceId,
          userId: input.userId,
          messageId: input.logicalMessageId,
        },
        recipients: [mailbox],
        subscriptionGroupId:
          input.subscriptionGroupId ??
          publication.subscriptionGroupId ??
          undefined,
      };
      const payload = JSON.stringify(envelope);
      const [created] = await tx
        .insert(newsletterSend)
        .values({
          id: sendId,
          publisherId: input.publisherId,
          workspaceId: input.workspaceId,
          routingOverride: input.espSelection
            ? { pin: input.espSelection }
            : null,
          logicalMessageId: input.logicalMessageId,
          userId: input.userId,
          broadcastId: input.tags?.broadcastId,
          journeyId: input.tags?.journeyId,
          mailboxHash: newsletterMailboxHash(mailbox),
          senderDomain,
          encryptedRecipient: encrypt(JSON.stringify([mailbox])),
          encryptedPayload: encrypt(payload),
          openTrackingTokenHash: tracking.openTrackingTokenHash,
          encryptedOpenTrackingToken: tracking.encryptedOpenTrackingToken,
          openTrackingOrigin: tracking.openTrackingOrigin,
          payloadHash: createHash("sha256").update(payload).digest("hex"),
          state: "queued",
          recipientCount: 1,
          expiresAt: new Date(Date.now() + 86_400_000),
        })
        .onConflictDoNothing({
          target: [newsletterSend.workspaceId, newsletterSend.logicalMessageId],
        })
        .returning();
      if (created) return created.id;
      const [winner] = await tx
        .select()
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.workspaceId, input.workspaceId),
            eq(newsletterSend.logicalMessageId, input.logicalMessageId),
          ),
        )
        .limit(1);
      if (
        !winner ||
        winner.publisherId !== input.publisherId ||
        winner.userId !== input.userId ||
        winner.mailboxHash !== newsletterMailboxHash(mailbox)
      )
        throw new NewsletterDeliveryError("Send identity conflict");
      return winner.id;
    });
    const [row] = await db()
      .select()
      .from(newsletterSend)
      .where(eq(newsletterSend.id, id))
      .limit(1);
    if (!row) throw new NewsletterDeliveryError();
    if (["queued", "submitting", "unknown", "accepted"].includes(row.state))
      return ok({
        type: InternalEventType.MessageQueued,
        sendId: row.id,
        state: row.state === "unknown" ? "unknown" : "queued",
        nextAttemptAt: row.nextAttemptAt.toISOString(),
      });
    const [owner] = row.accountId
      ? await db()
          .select({ provider: publisherSendgridAccount.provider })
          .from(publisherSendgridAccount)
          .where(eq(publisherSendgridAccount.id, row.accountId))
          .limit(1)
      : [{ provider: "SendGrid" as const }];
    if (!owner) throw new NewsletterDeliveryError();
    const adapter = sendingAdapterFor(owner.provider);
    return err({
      type: InternalEventType.MessageFailure,
      variant: {
        type: ChannelType.Email,
        provider: adapter.failure(409, row.error ?? "Newsletter send suppressed"),
      },
    });
  } catch (cause) {
    return err({
      type: InternalEventType.BadWorkspaceConfiguration,
      variant: {
        type: BadWorkspaceConfigurationType.MessageServiceProviderMisconfigured,
        message: cause instanceof NewsletterDeliveryError ||
          cause instanceof NewsletterInfrastructureError
          ? cause.message
          : "Newsletter delivery unavailable; check ESP selection, credentials and sender authorization",
      },
    });
  }
}

type Attempt = typeof newsletterSendAttempt.$inferSelect;

// route mirror
const ROUTE_CLEARED = {
  accountId: null,
  accountRevision: null,
  selection: null,
  candidateIpIds: null,
  connectionId: null,
  connectionRevision: null,
  ipId: null,
  poolId: null,
  encryptedCredential: null,
} as const;

function authorizesSender(
  connection: Pick<
    typeof sendingConnection.$inferSelect,
    "senderEmails" | "senderDomains"
  >,
  from: string,
): boolean {
  const address = from.trim().toLowerCase();
  return (
    connection.senderEmails.some((e) => e.toLowerCase() === address) ||
    connection.senderDomains.some((d) => d.toLowerCase() === address.split("@")[1])
  );
}

function envelopeFrom(envelope: Envelope): string {
  const { from } = envelope.mailData;
  return typeof from === "string" ? from : from.email;
}

async function deferClaim(
  tx: Tx,
  id: string,
  now: Date,
  error: string,
): Promise<void> {
  await tx
    .update(newsletterSend)
    .set({
      nextAttemptAt: new Date(now.getTime() + 60_000),
      updatedAt: now,
      error,
    })
    .where(eq(newsletterSend.id, id));
}

// attempt release
async function releaseAttempt(
  tx: Tx,
  row: Send,
  attempt: Attempt,
  patch: Partial<Send>,
): Promise<void> {
  await releaseCharges(tx, attempt.reservation);
  await tx
    .update(newsletterSendAttempt)
    .set({ state: "released", endedAt: new Date() })
    .where(eq(newsletterSendAttempt.id, attempt.id));
  await tx
    .update(newsletterSend)
    .set({ ...patch, ...ROUTE_CLEARED })
    .where(eq(newsletterSend.id, row.id));
}

/** Durable claim commits BEFORE the network request. Abandoned claims are unknown. */
async function attemptNewsletterSend(id: string): Promise<void> {
  const [candidate] = await db()
    .select()
    .from(newsletterSend)
    .where(eq(newsletterSend.id, id))
    .limit(1);
  if (!candidate || candidate.state !== "queued") return;
  const claimed = await db().transaction(async (tx) => {
    await barrier(tx, candidate.workspaceId);
    await publisherBarrier(tx, candidate.publisherId, true);
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`newsletter-optout:${candidate.workspaceId}`}, 0))`,
    );
    const [row] = await tx
      .select()
      .from(newsletterSend)
      .where(
        and(
          eq(newsletterSend.id, id),
          eq(newsletterSend.state, "queued"),
          sql`${newsletterSend.nextAttemptAt} <= now()`,
        ),
      )
      .for("update", { skipLocked: true });
    if (!row || !row.encryptedPayload) return false;
    const envelope = unpack<Envelope>(row.encryptedPayload);
    const now = new Date();
    const status = await eligible(row, envelope);
    if (
      row.expiresAt <= now ||
      status === "cancelled" ||
      (await isSuppressed(tx, row, envelope))
    ) {
      await tx
        .update(newsletterSend)
        .set({
          state: "suppressed",
          error: row.expiresAt <= now ? "Expired" : "Ineligible or suppressed",
          updatedAt: now,
        })
        .where(eq(newsletterSend.id, id));
      return false;
    }
    const fence = await pendingNegativeReceipt(tx, row, envelope);
    if (fence) {
      await deferForNegativeReceipt(tx, row.id, fence);
      return false;
    }
    if (!openTrackingReady(row, envelope)) {
      await tx.update(newsletterSend).set({
        error: "Open tracking unavailable",
        nextAttemptAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      }).where(eq(newsletterSend.id, id));
      return false;
    }
    // pause handling
    if (status !== "ready") {
      await deferClaim(tx, id, now, "Release gate closed or paused");
      return false;
    }
    // claim-time route
    const route = await resolveSendRoute({
      publisherId: row.publisherId,
      newsletterId: row.workspaceId,
      pin: row.routingOverride?.pin,
    }).catch(() => null);
    if (!route) {
      await deferClaim(tx, id, now, "No available route");
      return false;
    }
    const { account, connection } = route;
    if (
      !account.allowRealSends ||
      !account.allTrafficControlled ||
      connection.status !== "ready" ||
      !connection.encryptedApiKey ||
      connection.accountId !== account.id ||
      connection.publisherId !== row.publisherId
    ) {
      await deferClaim(tx, id, now, "Release gate closed or paused");
      return false;
    }
    if (!authorizesSender(connection, envelopeFrom(envelope))) {
      await deferClaim(tx, id, now, "No available route");
      return false;
    }
    const candidateIpIds = route.ips.map((ip) => ip.id).sort();
    try {
      await verifyPinnedNewsletterSelection({
        publisherId: row.publisherId,
        accountId: account.id,
        accountRevision: account.revision,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        selection: route.selection,
        candidateIpIds,
        providerPoolName: route.providerPoolName,
      });
    } catch {
      await deferClaim(tx, id, now, "Pinned ESP selection not verified");
      return false;
    }
    // admission time
    const admittedAt = new Date();
    if (row.expiresAt <= admittedAt) {
      await tx
        .update(newsletterSend)
        .set({ state: "suppressed", error: "Expired", updatedAt: admittedAt })
        .where(eq(newsletterSend.id, id));
      return false;
    }
    const [prior] = await tx
      .select()
      .from(newsletterSendAttempt)
      .where(eq(newsletterSendAttempt.sendId, id))
      .orderBy(desc(newsletterSendAttempt.attemptNo))
      .limit(1);
    // carried reservation
    const carried =
      prior?.state === "refused" &&
      prior.failoverClass === "rate_limited" &&
      prior.accountId === account.id
        ? prior.reservation
        : [];
    const charges = await reserveCapacity(
      tx,
      sendingAdapterFor(account.provider),
      {
        publisherId: row.publisherId,
        recipientCount: row.recipientCount,
        accountId: account.id,
        candidateIpIds,
      },
      { account, connection },
      admittedAt,
      carried,
    );
    if (!charges) {
      await deferClaim(tx, id, now, "Capacity deferred");
      return false;
    }
    await tx.insert(newsletterSendAttempt).values({
      sendId: row.id,
      attemptNo: row.attempts + 1,
      accountId: account.id,
      connectionId: connection.id,
      accountRevision: account.revision,
      connectionRevision: connection.revision,
      provider: account.provider,
      lane: route.selection,
      candidateIpIds,
      providerPoolName: route.providerPoolName ?? null,
      state: "submitting",
      reservation: [...carried, ...charges],
      routeDecision: {
        source: route.source,
        chosenAccountId: account.id,
        ...(carried.length ? { carriedFrom: prior?.id } : {}),
      },
      startedAt: admittedAt,
    });
    await tx
      .update(newsletterSend)
      .set({
        state: "submitting",
        accountId: account.id,
        accountRevision: account.revision,
        selection: route.selection,
        candidateIpIds,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        ipId: route.selection.mode === "ip" ? route.selection.ipId : null,
        poolId: route.pool?.id ?? null,
        encryptedCredential: connection.encryptedApiKey,
        reservedAt: admittedAt,
        attempts: row.attempts + 1,
        error: null,
        updatedAt: admittedAt,
      })
      .where(eq(newsletterSend.id, id));
    return true;
  });
  if (!claimed) return;
  await db().transaction(async (tx) => {
    await barrier(tx, candidate.workspaceId);
    await publisherBarrier(tx, candidate.publisherId, true);
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`newsletter-optout:${candidate.workspaceId}`}, 0))`,
    );
    const [row] = await tx
      .select()
      .from(newsletterSend)
      .where(
        and(eq(newsletterSend.id, id), eq(newsletterSend.state, "submitting")),
      )
      .for("update");
    if (
      !row ||
      !row.encryptedPayload ||
      !row.encryptedCredential ||
      !row.accountId ||
      !row.connectionId
    )
      return;
    const [attempt] = await tx
      .select()
      .from(newsletterSendAttempt)
      .where(
        and(
          eq(newsletterSendAttempt.sendId, id),
          eq(newsletterSendAttempt.attemptNo, row.attempts),
          eq(newsletterSendAttempt.state, "submitting"),
        ),
      )
      .limit(1);
    if (!attempt) return;
    const envelope = unpack<Envelope>(row.encryptedPayload);
    if (!openTrackingReady(row, envelope)) {
      await releaseAttempt(tx, row, attempt, {
        state: "queued",
        error: "Open tracking unavailable",
        nextAttemptAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      });
      return;
    }
    const [account] = await tx
      .select()
      .from(publisherSendgridAccount)
      .where(and(
        eq(publisherSendgridAccount.id, row.accountId),
        eq(publisherSendgridAccount.publisherId, row.publisherId),
      ))
      .limit(1);
    const [connection] = await tx
      .select()
      .from(sendingConnection)
      .where(eq(sendingConnection.id, row.connectionId))
      .limit(1);
    if (
      !account?.allowRealSends ||
      !account.allTrafficControlled ||
      connection?.status !== "ready" ||
      connection.accountId !== row.accountId ||
      connection.publisherId !== row.publisherId
    ) {
      await releaseAttempt(tx, row, attempt, {
        state: "queued",
        error: "Release gate closed or paused",
        nextAttemptAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      });
      return;
    }
    const submitStatus = await eligible(row, envelope);
    if (submitStatus === "cancelled" || (await isSuppressed(tx, row, envelope))) {
      await releaseAttempt(tx, row, attempt, {
        state: "suppressed",
        error: "Ineligible or suppressed",
        updatedAt: new Date(),
      });
      return;
    }
    const submitFence = await pendingNegativeReceipt(tx, row, envelope);
    if (submitFence) {
      await releaseAttempt(tx, row, attempt, { state: "queued" });
      await deferForNegativeReceipt(tx, row.id, submitFence);
      return;
    }
    if (submitStatus === "paused") {
      await releaseAttempt(tx, row, attempt, {
        state: "queued",
        error: "Release gate closed or paused",
        nextAttemptAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      });
      return;
    }
    // Recheck at the actual submission boundary against the claimed attempt.
    try {
      await verifyPinnedNewsletterSelection({
        publisherId: row.publisherId,
        accountId: attempt.accountId,
        accountRevision: attempt.accountRevision,
        connectionId: attempt.connectionId,
        connectionRevision: attempt.connectionRevision,
        selection: attempt.lane,
        candidateIpIds: attempt.candidateIpIds,
        providerPoolName: attempt.providerPoolName ?? undefined,
      });
    } catch {
      await releaseAttempt(tx, row, attempt, {
        state: "queued",
        error: "Pinned ESP selection not verified",
        nextAttemptAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      });
      return;
    }
    // admission window
    const submitAt = new Date();
    if (row.expiresAt <= submitAt) {
      await releaseAttempt(tx, row, attempt, {
        state: "suppressed",
        error: "Expired",
        updatedAt: submitAt,
      });
      return;
    }
    if (
      !row.reservedAt ||
      [3600, 86400].some(
        (seconds) =>
          windowStart(row.reservedAt!, seconds).getTime() !==
          windowStart(submitAt, seconds).getTime(),
      )
    ) {
      await releaseAttempt(tx, row, attempt, {
        state: "queued",
        error: "Capacity window advanced",
        nextAttemptAt: submitAt,
        updatedAt: submitAt,
      });
      return;
    }
    let outcome: SubmitOutcome;
    try {
      const key = decrypt(row.encryptedCredential);
      if (!key) throw new NewsletterDeliveryError();
      const adapter = sendingAdapterFor(account.provider);
      outcome = await adapter.submit({
        credential: key,
        request: adapter.buildRequest(normalizeEnvelope(envelope, row.id), {
          sendId: row.id,
          lane: attempt.providerPoolName
            ? { providerPoolName: attempt.providerPoolName }
            : {},
          region: account.region,
        }),
      });
    } catch {
      outcome = { kind: "unknown", reason: "uncertain" };
    }
    // attempt outcome
    const recorded = attemptOutcome(outcome);
    if (recorded.release) await releaseCharges(tx, attempt.reservation);
    await tx
      .update(newsletterSendAttempt)
      .set({
        state: recorded.state,
        failoverClass: recorded.failoverClass,
        providerStatus: recorded.providerStatus,
        providerCode: recorded.providerCode,
        providerMessageId: recorded.providerMessageId,
        endedAt: new Date(),
      })
      .where(eq(newsletterSendAttempt.id, attempt.id));
    await tx
      .update(newsletterSend)
      .set({
        ...submitOutcomeUpdate(outcome),
        ...(recorded.requeue ? ROUTE_CLEARED : {}),
      })
      .where(eq(newsletterSend.id, id));
  });
}

export async function getNewsletterSendStatus(input: {
  workspaceId: string;
  sendId: string;
}) {
  const [row] = await db()
    .select()
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.workspaceId, input.workspaceId),
        eq(newsletterSend.id, input.sendId),
      ),
    )
    .limit(1);
  if (!row) throw new NewsletterDeliveryError("Send not found", 404);
  return {
    sendId: row.id,
    state: row.state,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    error: row.error,
    accepted: row.state === "accepted",
    terminal: ["accepted", "unknown", "rejected", "suppressed"].includes(
      row.state,
    ),
  };
}
export async function getNewsletterSendStatusByMessageId(input: {
  workspaceId: string;
  messageId: string;
}) {
  const [row] = await db()
    .select({ id: newsletterSend.id })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.workspaceId, input.workspaceId),
        eq(newsletterSend.logicalMessageId, input.messageId),
      ),
    )
    .limit(1);
  return row
    ? getNewsletterSendStatus({
        workspaceId: input.workspaceId,
        sendId: row.id,
      })
    : null;
}
export async function getNewsletterBroadcastQueueStatus(input: {
  workspaceId: string;
  broadcastId: string;
}) {
  const rows = await db()
    .select({ state: newsletterSend.state, count: count() })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.workspaceId, input.workspaceId),
        eq(newsletterSend.broadcastId, input.broadcastId),
      ),
    )
    .groupBy(newsletterSend.state);
  const total = (states: string[]) =>
    rows
      .filter((row) => states.includes(row.state))
      .reduce((n, row) => n + row.count, 0);
  return {
    pending: total(["queued", "submitting"]),
    unknown: total(["unknown"]),
    rejected: total(["rejected"]),
    suppressed: total(["suppressed"]),
  };
}
export async function listNewsletterSends(input: {
  publisherId: string;
  newsletterId?: string;
  accountId?: string;
  state?: Send["state"];
  limit?: number;
  offset?: number;
}) {
  if (input.accountId) await requireAccount(input.publisherId, input.accountId);
  return db()
    .select({
      id: newsletterSend.id,
      logicalMessageId: newsletterSend.logicalMessageId,
      publisherId: newsletterSend.publisherId,
      workspaceId: newsletterSend.workspaceId,
      accountId: newsletterSend.accountId,
      accountRevision: newsletterSend.accountRevision,
      selection: newsletterSend.selection,
      candidateIpIds: newsletterSend.candidateIpIds,
      actualIp: newsletterSend.actualIp,
      connectionId: newsletterSend.connectionId,
      connectionRevision: newsletterSend.connectionRevision,
      ipId: newsletterSend.ipId,
      poolId: newsletterSend.poolId,
      state: newsletterSend.state,
      error: newsletterSend.error,
      attempts: newsletterSend.attempts,
      recipientCount: newsletterSend.recipientCount,
      createdAt: newsletterSend.createdAt,
      updatedAt: newsletterSend.updatedAt,
      nextAttemptAt: newsletterSend.nextAttemptAt,
      expiresAt: newsletterSend.expiresAt,
    })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.publisherId, input.publisherId),
        input.accountId ? eq(newsletterSend.accountId, input.accountId) : undefined,
        input.newsletterId
          ? eq(newsletterSend.workspaceId, input.newsletterId)
          : undefined,
        input.state ? eq(newsletterSend.state, input.state) : undefined,
      ),
    )
    .orderBy(newsletterSend.createdAt, newsletterSend.id)
    .limit(Math.min(input.limit ?? 100, 500))
    .offset(input.offset ?? 0);
}
async function countHoldingReceipts(
  publisherId: string,
  accountId: string | undefined,
  failedOnly: boolean,
): Promise<number> {
  const [result] = await db()
    .select({ count: count() })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .where(
      and(
        eq(sendingConnection.publisherId, publisherId),
        accountId ? eq(sendingConnection.accountId, accountId) : undefined,
        holdingReceipt(),
        failedOnly ? isNotNull(newsletterWebhookReceipt.failedAt) : undefined,
      ),
    );
  return result?.count ?? 0;
}
export async function getNewsletterDeliveryHealth(publisherId: string, accountId?: string) {
  if (accountId) {
    const [account] = await db().select({ id: publisherSendgridAccount.id })
      .from(publisherSendgridAccount)
      .where(and(
        eq(publisherSendgridAccount.id, accountId),
        eq(publisherSendgridAccount.publisherId, publisherId),
      ))
      .limit(1);
    if (!account) throw new NewsletterDeliveryError("ESP account not found", 404);
  }
  const states = await db()
    .select({ state: newsletterSend.state, count: count() })
    .from(newsletterSend)
    .where(and(
      eq(newsletterSend.publisherId, publisherId),
      accountId ? eq(newsletterSend.accountId, accountId) : undefined,
    ))
    .groupBy(newsletterSend.state);
  const receipts = await db()
    .select({ count: count() })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .where(
      and(
        eq(sendingConnection.publisherId, publisherId),
        accountId ? eq(sendingConnection.accountId, accountId) : undefined,
        isNull(newsletterWebhookReceipt.processedAt),
        isNull(newsletterWebhookReceipt.failedAt),
      ),
    );
  const [negativeReceipts] = await db()
    .select({ count: count() })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .where(
      and(
        eq(sendingConnection.publisherId, publisherId),
        accountId ? eq(sendingConnection.accountId, accountId) : undefined,
        holdingReceipt(),
        isNull(newsletterWebhookReceipt.failedAt),
      ),
    );
  const [negativeDeferred] = await db()
    .select({ count: count() })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.publisherId, publisherId),
        accountId ? eq(newsletterSend.accountId, accountId) : undefined,
        eq(newsletterSend.state, "queued"),
        eq(newsletterSend.error, NEGATIVE_RECEIPT_DEFERRAL),
      ),
    );
  return {
    states,
    pendingReceipts: receipts[0]?.count ?? 0,
    pendingNegativeReceipts: negativeReceipts?.count ?? 0,
    negativeReceiptDeferred: negativeDeferred?.count ?? 0,
    failedReceipts: await countHoldingReceipts(publisherId, accountId, true),
    heldMailboxes: await countHoldingReceipts(publisherId, accountId, false),
  };
}

export async function drainNewsletterSends(): Promise<void> {
  // A crash between a committed claim and recorded response cannot authorize a
  // resend. Keep its consumed budget and expose it for operator reconciliation.
  await db().transaction(async (tx) => {
    const abandoned = await tx
      .update(newsletterSend)
      .set({
        state: "unknown",
        error: "Abandoned submission; acceptance uncertain",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(newsletterSend.state, "submitting"),
          sql`${newsletterSend.updatedAt} < now() - interval '10 minutes'`,
        ),
      )
      .returning({ id: newsletterSend.id });
    if (!abandoned.length) return;
    await tx
      .update(newsletterSendAttempt)
      .set({
        state: "unknown",
        failoverClass: "unknown",
        providerCode: "abandoned",
        endedAt: new Date(),
      })
      .where(
        and(
          inArray(newsletterSendAttempt.sendId, abandoned.map((row) => row.id)),
          inArray(newsletterSendAttempt.state, ["reserved", "submitting"]),
        ),
      );
  });
  const rows = await db()
    .select({ id: newsletterSend.id })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.state, "queued"),
        sql`${newsletterSend.nextAttemptAt} <= now()`,
      ),
    )
    .orderBy(newsletterSend.nextAttemptAt)
    .limit(50);
  for (const row of rows) await attemptNewsletterSend(row.id);
  await projectNewsletterAcceptedSends();
}
async function projectNewsletterAcceptedSends(): Promise<void> {
  const rows = await db()
    .select({ id: newsletterSend.id, workspaceId: newsletterSend.workspaceId })
    .from(newsletterSend)
    .where(
      and(
        eq(newsletterSend.state, "accepted"),
        isNull(newsletterSend.acceptedEventAt),
        isNull(newsletterSend.erasedAt),
      ),
    )
    .limit(50);
  for (const candidate of rows) {
    await db().transaction(async (tx) => {
      await barrier(tx, candidate.workspaceId);
      const [row] = await tx
        .select()
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.id, candidate.id),
            isNull(newsletterSend.acceptedEventAt),
            isNull(newsletterSend.erasedAt),
          ),
        )
        .for("update", { skipLocked: true });
      if (!row?.encryptedPayload || !row.accountId) return;
      const envelope = unpack<Envelope>(row.encryptedPayload);
      const [owner] = await tx
        .select({ provider: publisherSendgridAccount.provider })
        .from(publisherSendgridAccount)
        .where(eq(publisherSendgridAccount.id, row.accountId))
        .limit(1);
      if (!owner) return;
      const adapter = sendingAdapterFor(owner.provider);
      await submitBatch(
        {
          workspaceId: row.workspaceId,
          data: {
            batch: [
              {
                type: EventType.Track,
                event: InternalEventType.MessageSent,
                userId: row.userId,
                messageId: uuidv5(
                  `newsletter-accepted:${row.id}`,
                  row.workspaceId,
                ),
                timestamp: row.updatedAt.toISOString(),
                properties: {
                  ...envelope.tags,
                  variant: acceptedVariant(
                    envelope.success,
                    adapter.acceptedProvider(row.providerMessageId),
                  ),
                  newsletterSendId: row.id,
                  sendingIpId: row.ipId,
                  sendingPoolId: row.poolId,
                  sendingAccountId: row.accountId,
                  senderDomain: row.senderDomain,
                  candidateIpIds: row.candidateIpIds,
                  actualIp: row.actualIp,
                  connectionId: row.connectionId,
                  providerMessageId: row.providerMessageId,
                },
              },
            ],
          },
        },
        { writeModeOverride: "ch-sync", workspaceLockHeld: true },
      );
      await tx
        .update(newsletterSend)
        .set({ acceptedEventAt: new Date() })
        .where(eq(newsletterSend.id, row.id));
    });
  }
}

export function verifyNewsletterWebhookSignature(
  input: WebhookSignatureInput,
): boolean {
  return sendgridAdapter.inbound.verify(input);
}

type CallbackEvent = Record<string, unknown> & {
  email: string;
  event: string;
  timestamp: number;
  sg_event_id?: string;
  sg_message_id?: string;
};
function eventIdentity(event: CallbackEvent): string {
  return (
    event.sg_event_id ||
    createHash("sha256")
      .update(
        JSON.stringify([
          event.event,
          event.sg_message_id ?? null,
          event["smtp-id"] ?? null,
          event.email.toLowerCase(),
          event.timestamp,
          event.url ?? null,
        ]),
      )
      .digest("hex")
  );
}
function observedSendingIp(event: CallbackEvent): string | undefined {
  // Engagement events carry the reader/proxy IP, not the outbound mail IP.
  return ["processed", "delivered", "deferred", "bounce", "dropped"].includes(event.event) &&
    typeof event.ip === "string" && isIP(event.ip)
    ? event.ip
    : undefined;
}
function providerIdentity(value: string): string {
  return value.split(".")[0] ?? value;
}
function callbackSendIdentity(event: CallbackEvent) {
  const sendId =
    typeof event.newsletterSendId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      event.newsletterSendId,
    )
      ? event.newsletterSendId
      : null;
  const smtpValue =
    typeof event["smtp-id"] === "string"
      ? event["smtp-id"].replace(/[<>]/g, "")
      : "";
  const smtp =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      smtpValue,
    )
      ? smtpValue
      : null;
  return or(
    sendId ? eq(newsletterSend.id, sendId) : undefined,
    smtp ? eq(newsletterSend.id, smtp) : undefined,
    smtpValue ? eq(newsletterSend.providerSmtpId, smtpValue) : undefined,
    event.sg_message_id
      ? eq(
          newsletterSend.providerMessageId,
          providerIdentity(event.sg_message_id),
        )
      : undefined,
  );
}

async function correlate(
  tx: Pick<Tx, "select">,
  connectionId: string,
  event: CallbackEvent,
): Promise<Send | undefined> {
  const identity = callbackSendIdentity(event);
  if (!identity) return undefined;
  const [match] = await tx
    .select({ send: newsletterSend })
    .from(newsletterSend)
    .innerJoin(sendingConnection, and(
      eq(sendingConnection.id, newsletterSend.connectionId),
      eq(sendingConnection.accountId, newsletterSend.accountId),
      eq(sendingConnection.publisherId, newsletterSend.publisherId),
    ))
    .where(
      and(eq(newsletterSend.connectionId, connectionId), identity),
    )
    .limit(1);
  const row = match?.send;
  if (!row || row.erasedAt || !row.encryptedRecipient || row.attempts === 0)
    return undefined;
  if (
    row.providerMessageId &&
    event.sg_message_id &&
    providerIdentity(row.providerMessageId) !==
      providerIdentity(event.sg_message_id)
  )
    return undefined;
  const recipients = unpack<string[]>(row.encryptedRecipient);
  return recipients.some(
    (email) =>
      newsletterMailboxHash(email) === newsletterMailboxHash(event.email),
  )
    ? row
    : undefined;
}

/** Signed raw receipt is durable before acknowledging the provider. */
export async function receiveNewsletterWebhook(input: {
  connectionId: string;
  rawBody: Buffer;
  signature: string;
  timestamp: string;
}): Promise<void> {
  const [connection] = await db()
    .select()
    .from(sendingConnection)
    .where(eq(sendingConnection.id, input.connectionId))
    .limit(1);
  if (
    !connection ||
    !verifyNewsletterWebhookSignature({
      ...input,
      keys: connection.webhookKeys,
    })
  )
    throw new NewsletterDeliveryError("Invalid callback signature", 401);
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.rawBody.toString("utf8"));
  } catch {
    throw new NewsletterDeliveryError("Invalid callback", 400);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > 1000 ||
    input.rawBody.length > 2_000_000
  )
    throw new NewsletterDeliveryError("Invalid callback", 400);
  for (const value of parsed) {
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.email !== "string" ||
      typeof value.event !== "string" ||
      !Number.isFinite(value.timestamp) ||
      Math.abs(value.timestamp) > 8_640_000_000_000
    )
      throw new NewsletterDeliveryError("Invalid callback", 400);
    for (const field of [
      "newsletterSendId",
      "sg_message_id",
      "sg_event_id",
      "smtp-id",
    ]) {
      if (
        value[field] !== undefined &&
        (typeof value[field] !== "string" || value[field].length > 1024)
      )
        throw new NewsletterDeliveryError("Invalid callback", 400);
    }
  }
  for (const event of parsed as CallbackEvent[]) {
    const hint = await correlate(db(), connection.id, event);
    await db().transaction(async (tx) => {
      if (hint) await barrier(tx, hint.workspaceId);
      const matched = await correlate(tx, connection.id, event);
      // Newly correlated evidence is rechecked under its erasure lock by the
      // drainer. Callback metadata never assigns a tenant or contact.
      const row = matched?.workspaceId === hint?.workspaceId ? matched : undefined;
      const mailboxHash = newsletterMailboxHash(event.email);
      const identity = callbackSendIdentity(event);
      const [erased] = row || !identity
        ? []
        : await tx
            .select({ id: newsletterSend.id })
            .from(newsletterSend)
            .where(
              and(
                eq(newsletterSend.connectionId, connection.id),
                isNotNull(newsletterSend.erasedAt),
                // Identity matches only discard evidence; they never assign
                // callback metadata to an erased contact, including CC/BCC.
                identity,
              ),
            )
            .limit(1);
      // Unmatched signed evidence stays encrypted until correlation arrives.
      // Erased identities retain only opaque dedupe/hash tombstones.
      await tx
        .insert(newsletterWebhookReceipt)
        .values({
          connectionId: connection.id,
          eventId: eventIdentity(event),
          sendId: row?.id,
          mailboxHash,
          negative:
            ["unsubscribe", "group_unsubscribe"].includes(event.event) ||
            newsletterSuppressionReason(event) !== null,
          encryptedPayload: erased ? null : encrypt(JSON.stringify(event)),
          processedAt: erased ? new Date() : null,
        })
        .onConflictDoNothing({
          target: [
            newsletterWebhookReceipt.connectionId,
            newsletterWebhookReceipt.eventId,
          ],
        });
    });
  }
}

export function newsletterSuppressionReason(event: {
  event: string;
  status?: unknown;
  type?: unknown;
  bounce_classification?: unknown;
}): SuppressionReason | null {
  if (event.event === "spamreport") return "complaint";
  // Provider unsubscribe is local to the newsletter of the immutable send.
  // Explicit publisher opt-outs enter through the authenticated suppression API.
  if (
    event.event === "bounce" &&
    (event.bounce_classification === "Invalid Address" ||
      event.status === "5.1.1")
  )
    return "invalid_mailbox";
  return null;
}

function receiptErrorCode(error: unknown): string {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const value = code ?? (error instanceof Error ? error.name : typeof error);
  return value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
}
async function recordReceiptFailure(id: string, error: unknown): Promise<void> {
  logger().error(
    {
      receiptId: id,
      errorName: error instanceof Error ? error.name : typeof error,
      errorCode:
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined,
    },
    "Newsletter webhook receipt processing failed",
  );
  // fresh statement after rollback
  try {
    const errorCode = receiptErrorCode(error);
    const [failed] = await db()
      .update(newsletterWebhookReceipt)
      .set({
        attempts: sql`${newsletterWebhookReceipt.attempts} + 1`,
        failedAt: sql`now()`,
        lastErrorCode: errorCode,
      })
      .where(
        and(
          eq(newsletterWebhookReceipt.id, id),
          isNull(newsletterWebhookReceipt.processedAt),
          isNull(newsletterWebhookReceipt.failedAt),
          eq(newsletterWebhookReceipt.negative, true),
          sql`${newsletterWebhookReceipt.receivedAt} <= now() - ${sql.raw(String(RECEIPT_FAILURE_HOURS))} * interval '1 hour'`,
        ),
      )
      .returning({ id: newsletterWebhookReceipt.id });
    if (failed) {
      logger().error(
        { receiptId: id, errorCode },
        "Newsletter negative receipt marked failed; mailbox remains held",
      );
      return;
    }
    await db()
      .update(newsletterWebhookReceipt)
      .set({
        attempts: sql`${newsletterWebhookReceipt.attempts} + 1`,
        lastErrorCode: errorCode,
        nextAttemptAt: sql`now() + least(3600000, 30000 * power(2, least(${newsletterWebhookReceipt.attempts}, 7))) * interval '1 millisecond'`,
      })
      .where(
        and(
          eq(newsletterWebhookReceipt.id, id),
          isNull(newsletterWebhookReceipt.processedAt),
        ),
      );
  } catch (bookkeeping) {
    logger().error(
      {
        receiptId: id,
        errorName:
          bookkeeping instanceof Error ? bookkeeping.name : typeof bookkeeping,
      },
      "Newsletter webhook receipt retry bookkeeping failed",
    );
  }
}
async function processNewsletterWebhookReceipts(): Promise<void> {
  const candidates = await db()
    .select({
      id: newsletterWebhookReceipt.id,
      connectionId: newsletterWebhookReceipt.connectionId,
      encryptedPayload: newsletterWebhookReceipt.encryptedPayload,
      publisherId: sendingConnection.publisherId,
    })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .where(
      and(
        isNull(newsletterWebhookReceipt.processedAt),
        isNull(newsletterWebhookReceipt.failedAt),
        sql`${newsletterWebhookReceipt.nextAttemptAt} <= now()`,
      ),
    )
    .orderBy(newsletterWebhookReceipt.nextAttemptAt)
    .limit(100);
  // per-receipt boundary
  const processReceipt = async (candidate: (typeof candidates)[number]) => {
    const hint = candidate.encryptedPayload
      ? await correlate(
          db(),
          candidate.connectionId,
          unpack<CallbackEvent>(candidate.encryptedPayload),
        )
      : undefined;
    await db().transaction(async (tx) => {
      if (hint) await barrier(tx, hint.workspaceId);
      await publisherBarrier(tx, candidate.publisherId);
      const [receipt] = await tx
        .select()
        .from(newsletterWebhookReceipt)
        .where(
          and(
            eq(newsletterWebhookReceipt.id, candidate.id),
            isNull(newsletterWebhookReceipt.processedAt),
          ),
        )
        .for("update", { skipLocked: true });
      if (!receipt?.encryptedPayload) return;
      const event = unpack<CallbackEvent>(receipt.encryptedPayload);
      const correlation = await correlate(tx, receipt.connectionId, event);
      if (correlation && correlation.workspaceId !== hint?.workspaceId) {
        // Correlation appeared since the hint query. Reacquire locks in
        // workspace -> publisher order on the next drain.
        await tx
          .update(newsletterWebhookReceipt)
          .set({ sendId: correlation.id })
          .where(eq(newsletterWebhookReceipt.id, receipt.id));
        return;
      }
      if (!correlation) {
        const identity = callbackSendIdentity(event);
        const [erased] = !identity ? [] : await tx
          .select({ id: newsletterSend.id })
          .from(newsletterSend)
          .where(
            and(
              eq(newsletterSend.connectionId, receipt.connectionId),
              isNotNull(newsletterSend.erasedAt),
              identity,
            ),
          )
          .limit(1);
        const expired =
          receipt.receivedAt.getTime() < Date.now() - 7 * 86_400_000;
        await tx
          .update(newsletterWebhookReceipt)
          .set(
            erased || expired
              ? { encryptedPayload: null, processedAt: new Date() }
              : {
                  attempts: receipt.attempts + 1,
                  nextAttemptAt: new Date(Date.now() + 30_000),
                },
          )
          .where(eq(newsletterWebhookReceipt.id, receipt.id));
        return;
      }
      const [row] = await tx
        .select()
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.id, correlation.id),
            eq(newsletterSend.connectionId, receipt.connectionId),
            eq(newsletterSend.publisherId, candidate.publisherId),
            isNull(newsletterSend.erasedAt),
          ),
        )
        .for("update");
      if (!row?.encryptedPayload || !row.encryptedRecipient) {
        await tx
          .update(newsletterWebhookReceipt)
          .set({ encryptedPayload: null, processedAt: new Date() })
          .where(eq(newsletterWebhookReceipt.id, receipt.id));
        return;
      }
      await tx
        .update(newsletterWebhookReceipt)
        .set({ sendId: row.id })
        .where(eq(newsletterWebhookReceipt.id, receipt.id));
      if (
        row.providerMessageId &&
        event.sg_message_id &&
        providerIdentity(row.providerMessageId) !==
          providerIdentity(event.sg_message_id)
      ) {
        await tx
          .update(newsletterWebhookReceipt)
          .set({ processedAt: new Date() })
          .where(eq(newsletterWebhookReceipt.id, receipt.id));
        return;
      }
      if (
        event.event === "processed" &&
        typeof event["smtp-id"] === "string"
      ) {
        await tx
          .update(newsletterSend)
          .set({ providerSmtpId: event["smtp-id"].replace(/[<>]/g, "") })
          .where(eq(newsletterSend.id, row.id));
      }
      const actualIp = observedSendingIp(event);
      if (actualIp) {
        await tx
          .update(newsletterSend)
          .set({ actualIp })
          .where(eq(newsletterSend.id, row.id));
      }
      const envelope = unpack<Envelope>(row.encryptedPayload);
      const reason = newsletterSuppressionReason(event);
      if (reason)
        await tx
          .insert(publisherSuppression)
          .values({
            publisherId: row.publisherId,
            mailboxHash: newsletterMailboxHash(event.email),
            encryptedMailbox: encrypt(event.email),
            reason,
            sourceNewsletterId: row.workspaceId,
            sourceEventId: receipt.eventId,
          })
          .onConflictDoUpdate({
            target: [
              publisherSuppression.publisherId,
              publisherSuppression.mailboxHash,
              publisherSuppression.reason,
            ],
            set: { active: true, updatedAt: new Date() },
          });
      const messageId = uuidv5(
        `newsletter-webhook:${receipt.connectionId}:${receipt.eventId}`,
        row.workspaceId,
      );
      const isPrimary =
        row.mailboxHash === newsletterMailboxHash(event.email);
      if (isPrimary) {
        const timestamp = new Date(event.timestamp * 1000).toISOString();
        if (
          ["unsubscribe", "group_unsubscribe", "group_resubscribe"].includes(
            event.event,
          ) &&
          envelope.subscriptionGroupId
        ) {
          await submitBatch(
            {
              workspaceId: row.workspaceId,
              data: {
                batch: [
                  buildSubscriptionChangeEventInner({
                    messageId,
                    userId: row.userId,
                    timestamp,
                    subscriptionGroupId: envelope.subscriptionGroupId,
                    action:
                      event.event === "group_resubscribe"
                        ? SubscriptionChange.Subscribe
                        : SubscriptionChange.Unsubscribe,
                  }),
                ],
              },
            },
            { writeModeOverride: "ch-sync", workspaceLockHeld: true },
          );
        } else {
          // Build identity ONLY from the stored send. All callback metadata,
          // including workspaceId/userId/messageId, is discarded.
          const normalized = sendgridEventToDF({
            sendgridEvent: {
              ...event,
              ...envelope.tags,
              event: event.event,
              timestamp: event.timestamp,
              email: event.email,
              workspaceId: row.workspaceId,
              userId: row.userId,
              messageId: row.logicalMessageId,
              "smtp-id": `<${row.id}>`,
              sg_message_id:
                event.sg_message_id ?? row.providerMessageId ?? row.id,
              sg_event_id: receipt.eventId,
            } as SendgridEvent,
          });
          if (normalized.isOk() && normalized.value.type === EventType.Track)
            await submitBatch(
              {
                workspaceId: row.workspaceId,
                data: {
                  context: {
                    source: SourceType.Webhook,
                    provider: EmailProviderType.SendGrid,
                  },
                  batch: [
                    {
                      ...normalized.value,
                      messageId,
                      timestamp,
                      properties: {
                        ...normalized.value.properties,
                        newsletterSendId: row.id,
                        sendingIpId: row.ipId,
                        sendingPoolId: row.poolId,
                        actualIp: actualIp ?? row.actualIp,
                        accountId: row.accountId,
                        sendingAccountId: row.accountId,
                        senderDomain: row.senderDomain,
                        candidateIpIds: row.candidateIpIds,
                        connectionId: row.connectionId,
                      },
                    },
                  ],
                },
              },
              { writeModeOverride: "ch-sync", workspaceLockHeld: true },
            );
        }
      }
      if (
        ["unsubscribe", "group_unsubscribe", "group_resubscribe"].includes(
          event.event,
        )
      ) {
        // Native projection finishes before taking this lock: its ingestion
        // hook uses a separate transaction in the same lock domain.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`newsletter-optout:${row.workspaceId}`}, 0))`,
        );
        const consent = {
          newsletterId: row.workspaceId,
          sourceEventId: messageId,
          occurredAt: new Date(event.timestamp * 1000),
          active: event.event !== "group_resubscribe",
        };
        await upsertNewsletterConsent(tx, {
          ...consent,
          kind: "mailbox",
          identityHash: newsletterMailboxHash(event.email),
        });
        if (isPrimary)
          await upsertNewsletterConsent(tx, {
            ...consent,
            kind: "contact",
            identityHash: newsletterContactHash(row.workspaceId, row.userId),
          });
      }
      if (
        ["processed", "delivered", "open", "click"].includes(event.event) &&
        ["unknown", "submitting"].includes(row.state)
      )
        await tx
          .update(newsletterSend)
          .set({ state: "accepted", updatedAt: new Date() })
          .where(eq(newsletterSend.id, row.id));
      await tx
        .update(newsletterWebhookReceipt)
        .set({ processedAt: new Date(), attempts: receipt.attempts + 1 })
        .where(eq(newsletterWebhookReceipt.id, receipt.id));
    });
  };
  for (const candidate of candidates) {
    try {
      await processReceipt(candidate);
    } catch (error) {
      await recordReceiptFailure(candidate.id, error);
    }
  }
}

// held mailboxes
function maskMailbox(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 1 ? "***" : `${email.slice(0, 1)}***${email.slice(at)}`;
}

function heldReason(event: CallbackEvent) {
  return (
    newsletterSuppressionReason(event) ??
    (event.event === "group_unsubscribe" ? "group_unsubscribe" : "unsubscribe")
  );
}

function heldStatus(receipt: {
  failedAt: Date | null;
  sendId: string | null;
  attempts: number;
}) {
  if (receipt.failedAt) return "failed" as const;
  if (!receipt.sendId) return "unmatched" as const;
  return receipt.attempts > 0 ? ("retrying" as const) : ("pending" as const);
}

export async function listHeldMailboxes(
  publisherId: string,
  options: { limit?: number; offset?: number } = {},
) {
  const held = await db()
    .select({
      receiptId: newsletterWebhookReceipt.id,
      encryptedPayload: newsletterWebhookReceipt.encryptedPayload,
      heldSince: newsletterWebhookReceipt.receivedAt,
      attempts: newsletterWebhookReceipt.attempts,
      failedAt: newsletterWebhookReceipt.failedAt,
      lastErrorCode: newsletterWebhookReceipt.lastErrorCode,
      sendId: newsletterWebhookReceipt.sendId,
      newsletterId: newsletterSend.workspaceId,
      newsletterName: workspace.name,
    })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .leftJoin(
      newsletterSend,
      eq(newsletterSend.id, newsletterWebhookReceipt.sendId),
    )
    .leftJoin(workspace, eq(workspace.id, newsletterSend.workspaceId))
    .where(
      and(eq(sendingConnection.publisherId, publisherId), holdingReceipt()),
    )
    .orderBy(newsletterWebhookReceipt.receivedAt, newsletterWebhookReceipt.id)
    .limit(Math.max(1, Math.min(options.limit ?? 25, 100)))
    .offset(Math.max(0, options.offset ?? 0));
  return held.map((item) => {
    let event: CallbackEvent | undefined;
    try {
      event = item.encryptedPayload
        ? unpack<CallbackEvent>(item.encryptedPayload)
        : undefined;
    } catch {
      event = undefined;
    }
    return {
      receiptId: item.receiptId,
      mailbox: event ? maskMailbox(event.email) : "***",
      newsletterId: item.newsletterId,
      newsletterName: item.newsletterName,
      reason: event ? heldReason(event) : "unknown",
      heldSince: item.heldSince.toISOString(),
      status: heldStatus(item),
      attempts: item.attempts,
      failedAt: item.failedAt?.toISOString() ?? null,
      lastErrorCode: item.lastErrorCode,
    };
  });
}

const resolutions = {
  release: { manual: "released", automatic: "auto_released" },
  suppress: { manual: "suppressed", automatic: "auto_suppressed" },
} as const;

async function resolveHeldMailbox(input: {
  publisherId: string;
  receiptId: string;
  action: "release" | "suppress";
  actor: string;
}) {
  const automatic = input.actor === HELD_MAILBOX_AUTOMATIC_ACTOR;
  const resolution =
    resolutions[input.action][automatic ? "automatic" : "manual"];
  return db().transaction(async (tx) => {
    await publisherBarrier(tx, input.publisherId);
    const [found] = await tx
      .select({
        receipt: newsletterWebhookReceipt,
        newsletterId: newsletterSend.workspaceId,
      })
      .from(newsletterWebhookReceipt)
      .innerJoin(
        sendingConnection,
        eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
      )
      .leftJoin(
        newsletterSend,
        eq(newsletterSend.id, newsletterWebhookReceipt.sendId),
      )
      .where(
        and(
          eq(sendingConnection.publisherId, input.publisherId),
          eq(newsletterWebhookReceipt.id, input.receiptId),
          holdingReceipt(),
        ),
      )
      .for("update", { of: newsletterWebhookReceipt });
    if (!found)
      throw new NewsletterDeliveryError("Held mailbox not found", 404);
    const { receipt } = found;
    if (input.action === "suppress") {
      const event = receipt.encryptedPayload
        ? unpack<CallbackEvent>(receipt.encryptedPayload)
        : undefined;
      if (!event?.email)
        throw new NewsletterDeliveryError("Held mailbox unavailable", 409);
      await tx
        .insert(publisherSuppression)
        .values({
          publisherId: input.publisherId,
          mailboxHash: newsletterMailboxHash(event.email),
          encryptedMailbox: encrypt(event.email),
          reason: "manual",
          sourceNewsletterId: found.newsletterId ?? undefined,
          sourceEventId: receipt.eventId,
        })
        .onConflictDoUpdate({
          target: [
            publisherSuppression.publisherId,
            publisherSuppression.mailboxHash,
            publisherSuppression.reason,
          ],
          set: { active: true, updatedAt: new Date() },
        });
    }
    const now = new Date();
    await tx
      .update(newsletterWebhookReceipt)
      .set({
        resolvedAt: now,
        resolution,
        resolvedBy: input.actor,
        ...(receipt.failedAt
          ? { processedAt: now, encryptedPayload: null }
          : {}),
      })
      .where(eq(newsletterWebhookReceipt.id, receipt.id));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      newsletterId: found.newsletterId,
      actor: input.actor,
      action: `held_mailbox.${automatic ? "auto_" : ""}${input.action}`,
      targetType: "held_mailbox_receipt",
      targetId: receipt.id,
      previous: { status: heldStatus(receipt) },
      next: { resolution },
    });
    logger().info(
      {
        publisherId: input.publisherId,
        receiptId: receipt.id,
        newsletterId: found.newsletterId,
        resolution,
        actor: input.actor,
      },
      "Held mailbox resolved",
    );
    return {
      receiptId: receipt.id,
      resolution,
      resolvedAt: now.toISOString(),
    };
  });
}

export function releaseHeldMailbox(input: {
  publisherId: string;
  receiptId: string;
  actor: string;
}) {
  return resolveHeldMailbox({ ...input, action: "release" });
}

export function suppressHeldMailbox(input: {
  publisherId: string;
  receiptId: string;
  actor: string;
}) {
  return resolveHeldMailbox({ ...input, action: "suppress" });
}

const HELD_MAILBOX_MODES = ["off", "suppress", "release"] as const;
type HeldMailboxMode = (typeof HELD_MAILBOX_MODES)[number];

export async function getHeldMailboxSettings(publisherId: string) {
  const [parent] = await db()
    .select()
    .from(publisher)
    .where(eq(publisher.workspaceId, publisherId))
    .limit(1);
  if (!parent) throw new NewsletterDeliveryError("Publisher not found", 404);
  const children = await db()
    .select({
      newsletterId: newsletter.workspaceId,
      name: workspace.name,
      mode: newsletter.heldMailboxMode,
      afterHours: newsletter.heldMailboxAfterHours,
    })
    .from(newsletter)
    .innerJoin(workspace, eq(workspace.id, newsletter.workspaceId))
    .where(eq(newsletter.publisherId, publisherId))
    .orderBy(workspace.name, newsletter.workspaceId);
  return {
    mode: parent.heldMailboxMode,
    afterHours: parent.heldMailboxAfterHours,
    newsletters: children,
  };
}

export async function updateHeldMailboxSettings(input: {
  publisherId: string;
  newsletterId?: string;
  mode: HeldMailboxMode | null;
  afterHours: number | null;
  actor: string;
}) {
  if (input.mode !== null && !HELD_MAILBOX_MODES.includes(input.mode))
    throw new NewsletterDeliveryError("Invalid held mailbox mode", 400);
  if (
    input.afterHours !== null &&
    (!Number.isInteger(input.afterHours) ||
      input.afterHours < 1 ||
      input.afterHours > 720)
  )
    throw new NewsletterDeliveryError("Invalid held mailbox hours", 400);
  if (!input.newsletterId && (input.mode === null || input.afterHours === null))
    throw new NewsletterDeliveryError(
      "Workspace settings require a mode and hours",
      400,
    );
  return db().transaction(async (tx) => {
    const target = input.newsletterId
      ? await tx
          .select({
            mode: newsletter.heldMailboxMode,
            afterHours: newsletter.heldMailboxAfterHours,
          })
          .from(newsletter)
          .where(
            and(
              eq(newsletter.workspaceId, input.newsletterId),
              eq(newsletter.publisherId, input.publisherId),
            ),
          )
          .for("update")
      : await tx
          .select({
            mode: publisher.heldMailboxMode,
            afterHours: publisher.heldMailboxAfterHours,
          })
          .from(publisher)
          .where(eq(publisher.workspaceId, input.publisherId))
          .for("update");
    const [previous] = target;
    if (!previous)
      throw new NewsletterDeliveryError(
        input.newsletterId ? "Newsletter not found" : "Publisher not found",
        404,
      );
    if (input.newsletterId)
      await tx
        .update(newsletter)
        .set({
          heldMailboxMode: input.mode,
          heldMailboxAfterHours: input.afterHours,
        })
        .where(eq(newsletter.workspaceId, input.newsletterId));
    else
      await tx
        .update(publisher)
        .set({
          heldMailboxMode: input.mode ?? undefined,
          heldMailboxAfterHours: input.afterHours ?? undefined,
        })
        .where(eq(publisher.workspaceId, input.publisherId));
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      newsletterId: input.newsletterId ?? null,
      actor: input.actor,
      action: "held_mailbox.settings",
      targetType: input.newsletterId
        ? "newsletter_held_mailbox_settings"
        : "publisher_held_mailbox_settings",
      targetId: input.newsletterId ?? input.publisherId,
      previous,
      next: { mode: input.mode, afterHours: input.afterHours },
    });
    logger().info(
      {
        publisherId: input.publisherId,
        newsletterId: input.newsletterId ?? null,
        actor: input.actor,
        previous,
        next: { mode: input.mode, afterHours: input.afterHours },
      },
      "Held mailbox settings changed",
    );
    return {
      newsletterId: input.newsletterId ?? null,
      mode: input.mode,
      afterHours: input.afterHours,
    };
  });
}

export async function applyHeldMailboxAutomation(): Promise<number> {
  const effectiveMode = sql<HeldMailboxMode>`coalesce(${newsletter.heldMailboxMode}, ${publisher.heldMailboxMode})`;
  const due = await db()
    .select({
      receiptId: newsletterWebhookReceipt.id,
      publisherId: sendingConnection.publisherId,
      mode: effectiveMode,
    })
    .from(newsletterWebhookReceipt)
    .innerJoin(
      sendingConnection,
      eq(sendingConnection.id, newsletterWebhookReceipt.connectionId),
    )
    .innerJoin(
      publisher,
      eq(publisher.workspaceId, sendingConnection.publisherId),
    )
    .leftJoin(
      newsletterSend,
      eq(newsletterSend.id, newsletterWebhookReceipt.sendId),
    )
    .leftJoin(
      newsletter,
      and(
        eq(newsletter.workspaceId, newsletterSend.workspaceId),
        eq(newsletter.publisherId, sendingConnection.publisherId),
      ),
    )
    .where(
      and(
        holdingReceipt(),
        sql`${effectiveMode} <> 'off'`,
        sql`${newsletterWebhookReceipt.receivedAt} <= now() - coalesce(${newsletter.heldMailboxAfterHours}, ${publisher.heldMailboxAfterHours}) * interval '1 hour'`,
      ),
    )
    .orderBy(newsletterWebhookReceipt.receivedAt)
    .limit(100);
  let resolved = 0;
  for (const item of due) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await resolveHeldMailbox({
        publisherId: item.publisherId,
        receiptId: item.receiptId,
        action: item.mode === "suppress" ? "suppress" : "release",
        actor: HELD_MAILBOX_AUTOMATIC_ACTOR,
      });
      resolved += 1;
    } catch (error) {
      logger().error(
        {
          receiptId: item.receiptId,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        "Held mailbox automatic resolution failed",
      );
    }
  }
  return resolved;
}

export async function drainNewsletterWebhookReceipts(): Promise<void> {
  await processNewsletterWebhookReceipts();
  try {
    await applyHeldMailboxAutomation();
  } catch (error) {
    logger().error(
      { errorName: error instanceof Error ? error.name : typeof error },
      "Held mailbox automation failed",
    );
  }
}

export async function deleteNewsletterDeliveryData(input: {
  workspaceId: string;
  userIds?: string[];
}): Promise<void> {
  if (input.userIds && !input.userIds.length) return;
  await db().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${DEVELOPMENT_PIXEL_ERASURE_LOCK}, 1))`);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${input.workspaceId}, 0))`,
    );
    const [publication] = await tx
      .select({ id: newsletter.workspaceId })
      .from(newsletter)
      .where(eq(newsletter.workspaceId, input.workspaceId));
    if (!publication) return;
    await eraseDevelopmentPixelEvents(tx, input.workspaceId, input.userIds);
    if (input.userIds)
      for (let offset = 0; offset < input.userIds.length; offset += 500)
        await tx
          .insert(newsletterErasure)
          .values(
            input.userIds
              .slice(offset, offset + 500)
              .map((id) => ({
                workspaceId: input.workspaceId,
                userHash: newsletterContactHash(input.workspaceId, id),
              })),
          )
          .onConflictDoNothing();
    for (;;) {
      const rows = await tx
        .select()
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.workspaceId, input.workspaceId),
            isNull(newsletterSend.erasedAt),
            input.userIds
              ? inArray(newsletterSend.userId, input.userIds)
              : undefined,
          ),
        )
        .limit(500)
        .for("update");
      if (!rows.length) break;
      await tx
        .insert(newsletterErasure)
        .values(
          rows.map((row) => ({
            workspaceId: input.workspaceId,
            userHash: newsletterContactHash(input.workspaceId, row.userId),
          })),
        )
        .onConflictDoNothing();
      const ids = rows.map((row) => row.id);
      await tx
        .update(newsletterWebhookReceipt)
        .set({ encryptedPayload: null, processedAt: new Date() })
        .where(inArray(newsletterWebhookReceipt.sendId, ids));
      const mailboxHashes = [
        ...new Set(
          rows.flatMap((row) =>
            row.encryptedRecipient
              ? unpack<string[]>(row.encryptedRecipient).map(
                  newsletterMailboxHash,
                )
              : [row.mailboxHash],
          ),
        ),
      ];
      const connectionIds = [
        ...new Set(rows.flatMap((row) => (row.connectionId ? [row.connectionId] : []))),
      ];
      for (
        let offset = 0;
        connectionIds.length > 0 && offset < mailboxHashes.length;
        offset += 500
      ) {
        const pending = await tx
          .select()
          .from(newsletterWebhookReceipt)
          .where(
            and(
              inArray(newsletterWebhookReceipt.connectionId, connectionIds),
              isNull(newsletterWebhookReceipt.sendId),
              isNotNull(newsletterWebhookReceipt.encryptedPayload),
              inArray(
                newsletterWebhookReceipt.mailboxHash,
                mailboxHashes.slice(offset, offset + 500),
              ),
            ),
          );
        for (const receipt of pending) {
          if (!receipt.encryptedPayload) continue;
          const identity = callbackSendIdentity(
            unpack<CallbackEvent>(receipt.encryptedPayload),
          );
          if (!identity) continue;
          const [owned] = await tx
            .select({ id: newsletterSend.id })
            .from(newsletterSend)
            .where(and(
              inArray(newsletterSend.id, ids),
              eq(newsletterSend.connectionId, receipt.connectionId),
              identity,
            ))
            .limit(1);
          if (owned)
            await tx.update(newsletterWebhookReceipt)
              .set({ encryptedPayload: null, processedAt: new Date() })
              .where(eq(newsletterWebhookReceipt.id, receipt.id));
        }
      }
      for (const row of rows)
        await tx
          .update(newsletterSend)
          .set({
            userId: newsletterContactHash(input.workspaceId, row.userId),
            logicalMessageId: createHash("sha256")
              .update(row.logicalMessageId)
              .digest("hex"),
            providerSmtpId: null,
            encryptedPayload: null,
            encryptedRecipient: null,
            encryptedCredential: null,
            openTrackingTokenHash: null,
            encryptedOpenTrackingToken: null,
            openTrackingOrigin: null,
            state: "suppressed",
            error: "Erased",
            erasedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(newsletterSend.id, row.id));
    }
  });
}
