import axios from "axios";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { SecretNames } from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import {
  AppFileType,
  BadWorkspaceConfigurationType,
  Base64EncodedFile,
  ParsedWebhookBody,
  WebhookTemplateResource,
} from "isomorphic-lib/src/types";
import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";

import config from "./config";
import { db, insert } from "./db";
import {
  newsletter,
  newsletterSuppression,
  publisher,
  publisherSuppression,
} from "./db/publisherSchema";
import { getStoredEmailForViewInBrowser } from "./viewInBrowser";
import {
  messageTemplate as dbMessageTemplate,
  secret as dbSecret,
  userProperty as dbUserProperty,
  workspace as dbWorkspace,
} from "./db/schema";
import {
  batchMessageUsers,
  sendEmail,
  sendWebhook,
  upsertMessageTemplate,
  SendMessageParametersEmail,
} from "./messaging";
import { upsertEmailProvider } from "./messaging/email";
import * as newsletterDelivery from "./newsletterDelivery";
import { NewsletterEmailInput } from "./newsletterDelivery";
import { ResolvedNewsletterSelection } from "./newsletterInfrastructure";
import * as newsletterInfrastructure from "./newsletterInfrastructure";
import {
  updateUserSubscriptions,
  upsertSubscriptionGroup,
  upsertSubscriptionSecret,
} from "./subscriptionGroups";
import {
  BatchMessageUsersResultTypeEnum,
  ChannelType,
  BackendMessageSendResult,
  EmailContentsType,
  EmailProviderType,
  EmailProviderTypeSchema,
  EmailTemplateResource,
  InternalEventType,
  MessageSkippedType,
  MessageTags,
  MessageTemplate,
  SubscriptionGroup,
  SubscriptionGroupType,
  UpsertMessageTemplateValidationErrorType,
  UserPropertyDefinitionType,
  Workspace,
} from "./types";

jest.mock("axios");

const mockAxios = axios as jest.Mocked<typeof axios>;

async function setupEmailTemplate(workspace: Workspace) {
  const templatePromise = insert({
    table: dbMessageTemplate,
    values: {
      id: randomUUID(),
      workspaceId: workspace.id,
      name: `template-${randomUUID()}`,
      definition: {
        type: ChannelType.Email,
        from: "support@company.com",
        subject: "Hello",
        body: "{% unsubscribe_link here %}.",
      } satisfies EmailTemplateResource,
      updatedAt: new Date(),
      createdAt: new Date(),
    },
  }).then(unwrap);
  const subscriptionGroupPromise = upsertSubscriptionGroup({
    workspaceId: workspace.id,
    name: `group-${randomUUID()}`,
    type: SubscriptionGroupType.OptOut,
    channel: ChannelType.Email,
  }).then(unwrap);

  const [template, subscriptionGroup] = await Promise.all([
    templatePromise,
    subscriptionGroupPromise,
    upsertEmailProvider({
      workspaceId: workspace.id,
      config: { type: EmailProviderType.Test },
    }),
    upsertSubscriptionSecret({
      workspaceId: workspace.id,
    }),
  ]);
  return { template, subscriptionGroup };
}

describe("messaging", () => {
  let workspace: Workspace;

  let queue: jest.SpyInstance<Promise<BackendMessageSendResult>, [NewsletterEmailInput]>;

  async function renderQueuedEmail(input: Omit<SendMessageParametersEmail, "channel">) {
    const result = await sendEmail(input);
    if (result.isErr()) return err(result.error);
    expect(result.value.type).toBe(InternalEventType.MessageQueued);
    const queued = queue.mock.lastCall?.[0];
    if (!queued) throw new Error("Expected a newsletter queue request");
    return ok(queued.success);
  }

  afterEach(() => jest.restoreAllMocks());
  beforeEach(async () => {
    workspace = unwrap(
      await insert({
        table: dbWorkspace,
        values: {
          id: randomUUID(),
          name: `workspace-${randomUUID()}`,
          updatedAt: new Date(),
          createdAt: new Date(),
        },
      }),
    );
    jest.spyOn(newsletterDelivery, "getNewsletterEmailContext").mockResolvedValue({
      publisherId: randomUUID(),
    });
    queue = jest.spyOn(newsletterDelivery, "sendNewsletterEmail")
      .mockResolvedValue(ok({
        type: InternalEventType.MessageQueued,
        sendId: randomUUID(),
        state: "queued",
        nextAttemptAt: new Date().toISOString(),
      }));
    jest.spyOn(newsletterInfrastructure, "resolveNewsletterSelection").mockResolvedValue({
      selection: { accountId: randomUUID(), mode: "automatic" },
    } as ResolvedNewsletterSelection);
  });

  it.each([false, true])(
    "renders explicit recipient tokens before the managed queue (preview=%s)",
    async (isPreview) => {
      const template = unwrap(await insert({
        table: dbMessageTemplate,
        values: {
          id: randomUUID(), workspaceId: workspace.id, name: `attribution-${randomUUID()}`,
          definition: {
            type: ChannelType.Email, emailContentsType: EmailContentsType.Code,
            identifierKey: "destination", from: "sender@example.invalid",
            subject: "Attribution",
            body: '<a href="https://example.invalid/read?subscriber_email={{subscriber_email}}&edition={{ user.edition | url_encode }}&hash={{subscriber_email_sha256}}#article">Read</a><a href="https://plain.invalid/?subscriber_email=authored">Literal</a>',
          } satisfies EmailTemplateResource,
          updatedAt: new Date(), createdAt: new Date(),
        },
      }));
      await upsertEmailProvider({ workspaceId: workspace.id, config: { type: EmailProviderType.Test } });
      const sent = unwrap(await renderQueuedEmail({
        workspaceId: workspace.id, templateId: template.id, userId: randomUUID(),
        providerOverride: EmailProviderType.SendGrid, isPreview, useDraft: false,
        messageTags: { messageId: randomUUID() },
        userPropertyAssignments: {
          email: "not-the-recipient@example.invalid",
          destination: '"Actual Reader" <actual+edition@example.invalid>',
          edition: "weekly & more",
        },
      }));
      if (sent.type !== InternalEventType.MessageSent || sent.variant.type !== ChannelType.Email) {
        throw new Error("Expected email delivery");
      }
      const match = /href="([^"]+)"/.exec(sent.variant.body);
      if (!match?.[1]) throw new Error("Rendered destination missing");
      const url = new URL(match[1].replace(/&amp;/g, "&"));
      expect(url.searchParams.get("subscriber_email")).toBe("actual+edition@example.invalid");
      expect(url.searchParams.get("edition")).toBe("weekly & more");
      expect(url.searchParams.get("hash")).toBe("6fa50bd680b2d952ddad4025b09c0a0d130f2f107831b67a33cfdeea252f1338");
      expect(sent.variant.body).toContain('href="https://plain.invalid/?subscriber_email=authored"');
      expect(url.hash).toBe("#article");
      expect(sent.variant.body).not.toContain("not-the-recipient");
    },
  );

  describe("preview text", () => {
    async function renderBody({
      previewText,
      body,
    }: {
      previewText?: string;
      body: string;
    }) {
      const template = unwrap(await insert({
        table: dbMessageTemplate,
        values: {
          id: randomUUID(), workspaceId: workspace.id, name: `preview-${randomUUID()}`,
          definition: {
            type: ChannelType.Email, emailContentsType: EmailContentsType.Code,
            from: "sender@example.invalid", subject: "Preview",
            body,
            ...(previewText === undefined ? {} : { previewText }),
          } satisfies EmailTemplateResource,
          updatedAt: new Date(), createdAt: new Date(),
        },
      }));
      await upsertEmailProvider({ workspaceId: workspace.id, config: { type: EmailProviderType.Test } });
      const sent = unwrap(await renderQueuedEmail({
        workspaceId: workspace.id, templateId: template.id, userId: randomUUID(),
        providerOverride: EmailProviderType.SendGrid, isPreview: true, useDraft: false,
        messageTags: { messageId: randomUUID() },
        userPropertyAssignments: { email: "reader@example.invalid", edition: "Spring <1>" },
      }));
      if (sent.type !== InternalEventType.MessageSent || sent.variant.type !== ChannelType.Email) {
        throw new Error("Expected email delivery");
      }
      return sent.variant.body;
    }

    const html = '<!DOCTYPE html><html><head></head><body style="margin:0"><p>Hi</p></body></html>';

    it("inserts a hidden preheader at the very start of the body when set", async () => {
      const body = await renderBody({ body: html, previewText: "Inside {{ user.edition }}" });
      const match = /<body[^>]*>(<span class="preheader"[^>]*>)([^<]*)<\/span>/.exec(body);
      if (!match) throw new Error("Preheader missing");
      expect(match[1]).toContain("display:none");
      expect(match[2]?.startsWith("Inside Spring &lt;1&gt;")).toBe(true);
      expect(body.indexOf("<p>Hi</p>")).toBeGreaterThan(body.indexOf("preheader"));
    });

    it.each([undefined, "", "   "])(
      "renders the body unchanged when preview text is %p",
      async (previewText) => {
        expect(await renderBody({ body: html, previewText })).toBe(html);
      },
    );
  });

  describe("newsletter default subscription group", () => {
    let defaultGroup: SubscriptionGroup;
    let restoreSecret: () => void;
    let templateId: string;
    const assignments = { email: "reader@example.com" };

    beforeEach(async () => {
      restoreSecret = installNewsletterSecretFixture();
      const setup = await setupEmailTemplate(workspace);
      templateId = setup.template.id;
      defaultGroup = setup.subscriptionGroup;
      const parent = unwrap(
        await insert({
          table: dbWorkspace,
          values: {
            id: randomUUID(),
            name: `publisher-${randomUUID()}`,
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }),
      );
      await db().insert(publisher).values({ workspaceId: parent.id });
      await db().insert(newsletter).values({
        workspaceId: workspace.id,
        publisherId: parent.id,
        slug: randomUUID(),
        subscriptionGroupId: defaultGroup.id,
        status: "active",
      });
    });

    afterEach(() => restoreSecret());

    function send(
      userId: string,
      subscriptionGroupDetails?: SendMessageParametersEmail["subscriptionGroupDetails"],
    ) {
      return sendEmail({
        workspaceId: workspace.id,
        templateId,
        userId,
        useDraft: false,
        userPropertyAssignments: assignments,
        subscriptionGroupDetails,
        messageTags: { messageId: randomUUID() },
        providerOverride: EmailProviderType.SendGrid,
      });
    }

    it("generates native unsubscribe headers and queues with the resolved group when the node omits one", async () => {
      const result = await send(randomUUID());
      expect(result.isOk()).toBe(true);
      const queued = queue.mock.lastCall?.[0];
      expect(queued?.subscriptionGroupId).toBe(defaultGroup.id);
      const headers = queued?.mailData.headers;
      expect(headers?.["List-Unsubscribe-Post"]).toBe(
        "List-Unsubscribe=One-Click",
      );
      const url = new URL(
        headers?.["List-Unsubscribe"]?.replace(/^<|>$/g, "") ?? "",
      );
      expect(url.searchParams.get("s")).toBe(defaultGroup.id);
      expect(url.searchParams.get("sub")).toBe("0");
      expect(headers?.["List-ID"]).toContain(defaultGroup.id);
    });

    it("skips an unsubscribed recipient before queueing", async () => {
      const userId = randomUUID();
      await updateUserSubscriptions({
        workspaceId: workspace.id,
        userUpdates: [{ userId, changes: { [defaultGroup.id]: false } }],
      });
      const result = await send(userId);
      expect(result.isErr()).toBe(true);
      if (result.isOk()) {
        throw new Error("Expected skipped send");
      }
      expect(result.error.type).toBe(InternalEventType.MessageSkipped);
      expect(queue).not.toHaveBeenCalled();
    });

    it("keeps an explicit custom group", async () => {
      const custom = unwrap(
        await upsertSubscriptionGroup({
          workspaceId: workspace.id,
          name: `custom-${randomUUID()}`,
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        }),
      );
      const result = await send(randomUUID(), {
        id: custom.id,
        name: custom.name,
        type: SubscriptionGroupType.OptOut,
        action: null,
      });
      expect(result.isOk()).toBe(true);
      const queued = queue.mock.lastCall?.[0];
      expect(queued?.subscriptionGroupId).toBe(custom.id);
      const url = new URL(
        queued?.mailData.headers?.["List-Unsubscribe"]?.replace(/^<|>$/g, "") ??
          "",
      );
      expect(url.searchParams.get("s")).toBe(custom.id);
    });

    it("issues no live signature or unsubscribe headers in a preview of a real contact", async () => {
      const userId = randomUUID();
      const withHeaders = unwrap(
        await insert({
          table: dbMessageTemplate,
          values: {
            id: randomUUID(),
            workspaceId: workspace.id,
            name: `preview-${randomUUID()}`,
            definition: {
              type: ChannelType.Email,
              from: "support@company.com",
              subject: "Preview",
              body: '<a href="{% unsubscribe_url %}">u</a><a href="{% subscription_management_url %}">m</a>',
              headers: [
                { name: "List-Unsubscribe", value: "<{% unsubscribe_url %}>" },
                {
                  name: "List-Unsubscribe-Post",
                  value: "List-Unsubscribe=One-Click",
                },
                { name: "X-Preview", value: "1" },
              ],
            } satisfies EmailTemplateResource,
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }),
      );
      const render = (isPreview: boolean) =>
        sendEmail({
          workspaceId: workspace.id,
          templateId: withHeaders.id,
          userId,
          useDraft: false,
          isPreview,
          userPropertyAssignments: { ...assignments, id: userId },
          messageTags: { messageId: randomUUID() },
          providerOverride: EmailProviderType.SendGrid,
        });
      const hashes = (html: string) =>
        [...html.matchAll(/href="([^"]+)"/g)].map((match) =>
          new URL(match[1]!.replace(/&amp;/g, "&")).searchParams.get("h"),
        );

      expect((await render(true)).isOk()).toBe(true);
      const preview = queue.mock.lastCall?.[0];
      expect(preview?.mailData.headers).toEqual({ "X-Preview": "1" });
      expect(hashes(preview?.mailData.html as string)).toEqual([
        "preview",
        "preview",
      ]);

      expect((await render(false)).isOk()).toBe(true);
      const live = queue.mock.lastCall?.[0];
      expect(live?.mailData.headers?.["List-Unsubscribe-Post"]).toBe(
        "List-Unsubscribe=One-Click",
      );
      const liveHashes = hashes(live?.mailData.html as string);
      expect(liveHashes).toHaveLength(2);
      liveHashes.forEach((hash) => expect(hash).toMatch(/^[0-9a-f]{64}$/));
    });

    describe("always send", () => {
      async function unsubscribedUser() {
        const userId = randomUUID();
        await updateUserSubscriptions({
          workspaceId: workspace.id,
          userUpdates: [{ userId, changes: { [defaultGroup.id]: false } }],
        });
        return userId;
      }

      function sendAlways(
        userId: string,
        extra: Partial<SendMessageParametersEmail> = {},
      ) {
        return sendEmail({
          workspaceId: workspace.id,
          templateId,
          userId,
          useDraft: false,
          userPropertyAssignments: assignments,
          messageTags: { messageId: randomUUID() },
          providerOverride: EmailProviderType.SendGrid,
          alwaysSend: true,
          ...extra,
        });
      }

      it("queues for an unsubscribed recipient without group, unsubscribe headers or links", async () => {
        const userId = await unsubscribedUser();
        const result = await sendAlways(userId);
        expect(result.isOk()).toBe(true);
        const queued = queue.mock.lastCall?.[0];
        expect(queued?.alwaysSend).toBe(true);
        expect(queued?.subscriptionGroupId).toBeUndefined();
        expect(queued?.tags).toMatchObject({ alwaysSend: "true" });
        expect(queued?.mailData.customArgs).toMatchObject({
          alwaysSend: "true",
        });
        const headerNames = Object.keys(queued?.mailData.headers ?? {}).map(
          (name) => name.toLowerCase(),
        );
        expect(headerNames).not.toContain("list-unsubscribe");
        expect(headerNames).not.toContain("list-unsubscribe-post");
        expect(headerNames).not.toContain("list-id");
        const html = queued?.mailData.html as string;
        expect(html).toContain("df-unsubscribe");
        expect(html).not.toContain("href=");
      });

      it("leaves consent and suppression rows untouched", async () => {
        const userId = await unsubscribedUser();
        const count = async () => ({
          local: (
            await db()
              .select()
              .from(newsletterSuppression)
              .where(eq(newsletterSuppression.newsletterId, workspace.id))
          ).length,
          publisher: (await db().select().from(publisherSuppression)).length,
        });
        const before = await count();
        expect((await sendAlways(userId)).isOk()).toBe(true);
        expect(await count()).toEqual(before);
        const normal = await send(userId);
        expect(normal.isErr()).toBe(true);
      });

      it("strips template unsubscribe headers", async () => {
        const userId = await unsubscribedUser();
        const withHeaders = unwrap(
          await insert({
            table: dbMessageTemplate,
            values: {
              id: randomUUID(),
              workspaceId: workspace.id,
              name: `headers-${randomUUID()}`,
              definition: {
                type: ChannelType.Email,
                from: "support@company.com",
                subject: "Receipt",
                body: "<p>Thanks</p>",
                headers: [
                  {
                    name: "List-Unsubscribe",
                    value: "<https://example.com/u>",
                  },
                  {
                    name: "list-unsubscribe-post",
                    value: "List-Unsubscribe=One-Click",
                  },
                  { name: "X-Receipt", value: "1" },
                ],
              } satisfies EmailTemplateResource,
              updatedAt: new Date(),
              createdAt: new Date(),
            },
          }),
        );
        const result = await sendAlways(userId, { templateId: withHeaders.id });
        expect(
          result.isOk(),
          JSON.stringify(result.isErr() ? result.error : null),
        ).toBe(true);
        expect(queue.mock.lastCall?.[0].mailData.headers).toEqual({
          "X-Receipt": "1",
        });
      });

      it("rejects a subscription group on an always send email", async () => {
        const result = await sendAlways(randomUUID(), {
          subscriptionGroupDetails: {
            id: defaultGroup.id,
            name: defaultGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
        });
        expect(result.isErr() && result.error.type).toBe(
          InternalEventType.BadWorkspaceConfiguration,
        );
        expect(queue).not.toHaveBeenCalled();
      });
    });
  });

  describe("sendEmail", () => {
    it.each(["PostMark", "MailChimp", "UnknownProvider", ""])(
      "rejects an unsupported runtime override %p",
      async (providerOverride) => {
        const { template } = await setupEmailTemplate(workspace);
        const result = await sendEmail({
          workspaceId: workspace.id,
          templateId: template.id,
          userId: "test-user",
          userPropertyAssignments: { email: "test@example.com" },
          useDraft: false,
          providerOverride: providerOverride as EmailProviderTypeSchema,
          messageTags: {
            workspaceId: workspace.id,
            templateId: template.id,
            messageId: randomUUID(),
            runId: randomUUID(),
            nodeId: randomUUID(),
            workspaceOccupantId: randomUUID(),
            workspaceOccupantType: "User",
          },
        });
        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr()).toEqual({
          type: InternalEventType.BadWorkspaceConfiguration,
          variant: {
            type: BadWorkspaceConfigurationType.MessageServiceProviderMisconfigured,
            message: "unsupported_newsletter_provider",
          },
        });
      },
    );

    it.each([EmailProviderType.SendGrid, EmailProviderType.Telnyx, EmailProviderType.Test])(
      "rejects non-newsletter %s sends instead of using an untracked provider",
      async (providerOverride) => {
        jest.mocked(newsletterDelivery.getNewsletterEmailContext).mockResolvedValue(null);
        const { template } = await setupEmailTemplate(workspace);
        mockAxios.post.mockClear();
        const result = await sendEmail({
          workspaceId: workspace.id, templateId: template.id,
          userId: "legacy-contact", useDraft: false, providerOverride,
          userPropertyAssignments: { email: "recipient@example.com" },
          messageTags: { messageId: randomUUID() },
        });
        expect(result._unsafeUnwrapErr()).toEqual({
          type: InternalEventType.BadWorkspaceConfiguration,
          variant: {
            type: BadWorkspaceConfigurationType.MessageServiceProviderMisconfigured,
            message: "Email sending requires a newsletter and tracked recipient send",
          },
        });
        expect(queue).not.toHaveBeenCalled();
        expect(mockAxios.post).not.toHaveBeenCalled();
      },
    );

    describe("when an email to a user with a numeric id includes an unsusbcribe link tag", () => {
      let template: MessageTemplate;
      let subscriptionGroup: SubscriptionGroup;
      beforeEach(async () => {
        ({ template, subscriptionGroup } = await setupEmailTemplate(workspace));
      });
      it("should render the tag", async () => {
        const userId = 1234;
        const email = "test@email.com";

        const payload = await renderQueuedEmail({
          workspaceId: workspace.id,
          templateId: template.id,
          messageTags: {
            workspaceId: workspace.id,
            templateId: template.id,
            runId: "run-id-1",
            nodeId: "node-id-1",
            messageId: "message-id-1",
          } satisfies MessageTags,
          userPropertyAssignments: {
            id: userId,
            email,
          },
          userId: String(userId),
          useDraft: false,
          subscriptionGroupDetails: {
            id: subscriptionGroup.id,
            name: subscriptionGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
          providerOverride: EmailProviderType.SendGrid,
        });
        const unwrapped = unwrap(payload);
        expect(unwrapped.type).toBe(InternalEventType.MessageSent);
        if (unwrapped.type !== InternalEventType.MessageSent) {
          throw new Error("Expected rendered newsletter success content");
        }
        expect(unwrapped.variant.to).toBe(email);

        if (unwrapped.variant.type !== ChannelType.Email) {
          throw new Error("Message should be of type Email");
        }
        expect(unwrapped.variant.subject).toBe("Hello");
        expect(unwrapped.variant.from).toBe("support@company.com");
        expect(unwrapped.variant.body).toMatch(/href="([^"]+)"/);
      });
    });

    describe("when template has custom identifierKey", () => {
      let template: MessageTemplate;
      let subscriptionGroup: SubscriptionGroup;

      beforeEach(async () => {
        template = await insert({
          table: dbMessageTemplate,
          values: {
            id: randomUUID(),
            workspaceId: workspace.id,
            name: `template-${randomUUID()}`,
            definition: {
              type: ChannelType.Email,
              from: "support@company.com",
              subject: "Hello Manager",
              body: "{% unsubscribe_link here %}.",
              identifierKey: "managerEmail",
            } satisfies EmailTemplateResource,
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }).then(unwrap);

        subscriptionGroup = await upsertSubscriptionGroup({
          workspaceId: workspace.id,
          name: `group-${randomUUID()}`,
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        }).then(unwrap);

        await Promise.all([
          upsertEmailProvider({
            workspaceId: workspace.id,
            config: { type: EmailProviderType.Test },
          }),
          upsertSubscriptionSecret({
            workspaceId: workspace.id,
          }),
        ]);
      });

      it("should send to the custom identifier key address", async () => {
        const payload = await renderQueuedEmail({
          workspaceId: workspace.id,
          templateId: template.id,
          messageTags: {
            workspaceId: workspace.id,
            templateId: template.id,
            runId: "run-id-1",
            nodeId: "node-id-1",
            messageId: "message-id-1",
          } satisfies MessageTags,
          userPropertyAssignments: {
            id: "user-123",
            email: "user@example.com",
            managerEmail: "manager@company.com",
          },
          userId: "user-123",
          useDraft: false,
          subscriptionGroupDetails: {
            id: subscriptionGroup.id,
            name: subscriptionGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
          providerOverride: EmailProviderType.SendGrid,
        });

        const result = unwrap(payload);
        expect(result.type).toBe(InternalEventType.MessageSent);
        if (result.type === InternalEventType.MessageSent) {
          expect(result.variant.to).toBe("manager@company.com");
        }
      });

      it("should skip message when custom identifierKey property is missing", async () => {
        const payload = await sendEmail({
          workspaceId: workspace.id,
          templateId: template.id,
          messageTags: {
            workspaceId: workspace.id,
            templateId: template.id,
            runId: "run-id-1",
            nodeId: "node-id-1",
            messageId: "message-id-1",
          } satisfies MessageTags,
          userPropertyAssignments: {
            id: "user-123",
            email: "user@example.com",
            // managerEmail is intentionally missing
          },
          userId: "user-123",
          useDraft: false,
          subscriptionGroupDetails: {
            id: subscriptionGroup.id,
            name: subscriptionGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
          providerOverride: EmailProviderType.SendGrid,
        });

        expect(payload.isErr()).toBe(true);
        if (payload.isErr()) {
          expect(payload.error.type).toBe(InternalEventType.MessageSkipped);
          if (payload.error.type === InternalEventType.MessageSkipped) {
            expect(payload.error.variant.type).toBe(
              MessageSkippedType.MissingIdentifier,
            );
          }
        }
      });

      it("should generate unsubscribe link with custom identifierKey", async () => {
        const payload = await renderQueuedEmail({
          workspaceId: workspace.id,
          templateId: template.id,
          messageTags: {
            workspaceId: workspace.id,
            templateId: template.id,
            runId: "run-id-1",
            nodeId: "node-id-1",
            messageId: "message-id-1",
          } satisfies MessageTags,
          userPropertyAssignments: {
            id: "user-123",
            email: "user@example.com",
            managerEmail: "manager@company.com",
          },
          userId: "user-123",
          useDraft: false,
          subscriptionGroupDetails: {
            id: subscriptionGroup.id,
            name: subscriptionGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
          providerOverride: EmailProviderType.SendGrid,
        });

        const result = unwrap(payload);
        if (
          result.type !== InternalEventType.MessageSent ||
          result.variant.type !== ChannelType.Email
        ) {
          throw new Error("Expected email message sent");
        }

        // Extract unsubscribe URL from body
        const unsubscribeMatch = result.variant.body.match(/href="([^"]+)"/);
        expect(unsubscribeMatch).toBeDefined();
        expect(unsubscribeMatch?.[1]).toBeDefined();

        const bodyUnsubscribeUrl = new URL(unsubscribeMatch![1]!);
        expect(bodyUnsubscribeUrl.searchParams.get("ik")).toEqual(
          "managerEmail",
        );
        expect(bodyUnsubscribeUrl.searchParams.get("i")).toEqual(
          "manager@company.com",
        );

        // Verify List-Unsubscribe header also uses custom identifierKey
        const listUnsubscribeHeader = result.variant.headers?.["List-Unsubscribe"];
        expect(listUnsubscribeHeader).toBeDefined();
        // Extract URL from header format: <url>
        const headerUrlMatch = listUnsubscribeHeader?.match(/<([^>]+)>/);
        expect(headerUrlMatch?.[1]).toBeDefined();
        const headerUnsubscribeUrl = new URL(headerUrlMatch![1]!);
        expect(headerUnsubscribeUrl.searchParams.get("ik")).toEqual(
          "managerEmail",
        );
        expect(headerUnsubscribeUrl.searchParams.get("i")).toEqual(
          "manager@company.com",
        );
      });
    });

    describe("when template does not have custom identifierKey", () => {
      let defaultTemplate: MessageTemplate;
      let subscriptionGroup: SubscriptionGroup;

      beforeEach(async () => {
        defaultTemplate = await insert({
          table: dbMessageTemplate,
          values: {
            id: randomUUID(),
            workspaceId: workspace.id,
            name: `template-${randomUUID()}`,
            definition: {
              type: ChannelType.Email,
              from: "support@company.com",
              subject: "Hello User",
              body: "<html><body>Test body.</body></html>",
              // no identifierKey - should fall back to "email"
            } satisfies EmailTemplateResource,
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }).then(unwrap);

        subscriptionGroup = await upsertSubscriptionGroup({
          workspaceId: workspace.id,
          name: `group-${randomUUID()}`,
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        }).then(unwrap);

        await Promise.all([
          upsertEmailProvider({
            workspaceId: workspace.id,
            config: { type: EmailProviderType.Test },
          }),
          upsertSubscriptionSecret({
            workspaceId: workspace.id,
          }),
        ]);
      });

      it("should fall back to default email identifier", async () => {
        const payload = await renderQueuedEmail({
          workspaceId: workspace.id,
          templateId: defaultTemplate.id,
          messageTags: {
            workspaceId: workspace.id,
            templateId: defaultTemplate.id,
            runId: "run-id-1",
            nodeId: "node-id-1",
            messageId: "message-id-1",
          } satisfies MessageTags,
          userPropertyAssignments: {
            id: "user-123",
            email: "user@example.com",
            managerEmail: "manager@company.com",
          },
          userId: "user-123",
          useDraft: false,
          subscriptionGroupDetails: {
            id: subscriptionGroup.id,
            name: subscriptionGroup.name,
            type: SubscriptionGroupType.OptOut,
            action: null,
          },
          providerOverride: EmailProviderType.SendGrid,
        });

        const result = unwrap(payload);
        expect(result.type).toBe(InternalEventType.MessageSent);
        if (result.type === InternalEventType.MessageSent) {
          expect(result.variant.to).toBe("user@example.com"); // Falls back to email
        }
      });
    });
  });

  describe("sendWebhook", () => {
    describe("when your webhook includes screts", () => {
      let templateId: string;
      beforeEach(async () => {
        const mockResponse = {
          data: { message: "Data from base axios call" },
          status: 200,
          statusText: "OK",
          headers: {},
          config: {},
        };

        mockAxios.request.mockResolvedValue(mockResponse);

        unwrap(
          await insert({
            table: dbSecret,
            values: {
              id: randomUUID(),
              workspaceId: workspace.id,
              name: SecretNames.Webhook,
              configValue: {
                type: ChannelType.Webhook,
                ApiKey: "1234",
              },
            },
          }),
        );
      });

      describe("when the template is successfully sent", () => {
        beforeEach(async () => {
          const template = unwrap(
            await upsertMessageTemplate({
              name: randomUUID(),
              workspaceId: workspace.id,
              definition: {
                type: ChannelType.Webhook,
                identifierKey: "id",
                body: JSON.stringify({
                  config: {
                    url: "https://dittofeed-test.com",
                    method: "POST",
                    responseType: "json",
                    data: {
                      message: "{{ user.firstName }}",
                    },
                  },
                  secret: {
                    headers: {
                      Authorization: "{{ secrets.ApiKey }}",
                    },
                  },
                } satisfies ParsedWebhookBody),
              } satisfies WebhookTemplateResource,
            }),
          );
          templateId = template.id;
        });
        it("the returned message sent event should replace secrets with placeholder text", async () => {
          const userId = randomUUID();
          const result = await sendWebhook({
            workspaceId: workspace.id,
            templateId,
            userPropertyAssignments: {
              id: randomUUID(),
              firstName: "John",
            },
            messageTags: {
              workspaceId: workspace.id,
              templateId,
              runId: randomUUID(),
              nodeId: randomUUID(),
              messageId: randomUUID(),
              userId,
            } satisfies MessageTags,
            useDraft: false,
            userId,
          });
          if (result.isErr()) {
            throw new Error(JSON.stringify(result.error));
          }
          const { value } = result;
          if (value.type !== InternalEventType.MessageSent) {
            throw new Error(`Expected message sent event, got ${value.type}`);
          }
          if (value.variant.type !== ChannelType.Webhook) {
            throw new Error(
              `Expected webhook event, got ${value.variant.type}`,
            );
          }
          expect(value.variant.request.headers?.Authorization).toBeUndefined();
        });
        describe("with a rendering error", () => {
          beforeEach(async () => {
            const template = unwrap(
              await upsertMessageTemplate({
                name: randomUUID(),
                workspaceId: workspace.id,
                definition: {
                  type: ChannelType.Webhook,
                  identifierKey: "id",
                  body: JSON.stringify({
                    myInvalidKey: "{{ secrets.ApiKey }}",
                  }),
                } satisfies WebhookTemplateResource,
              }),
            );
            templateId = template.id;
          });
          it("should not expose secret in event", async () => {
            const userId = randomUUID();
            const result = await sendWebhook({
              workspaceId: workspace.id,
              templateId,
              userPropertyAssignments: {
                id: randomUUID(),
              },
              messageTags: {
                workspaceId: workspace.id,
                templateId,
                runId: randomUUID(),
                nodeId: randomUUID(),
                messageId: randomUUID(),
                userId,
              } satisfies MessageTags,
              useDraft: false,
              userId,
            });
            if (result.isOk()) {
              throw new Error("Expected error, got ok");
            }
            const { error } = result;
            if (error.type !== InternalEventType.BadWorkspaceConfiguration) {
              throw new Error(
                `Expected message template render error event, got ${error.type}`,
              );
            }
            if (
              error.variant.type !==
              BadWorkspaceConfigurationType.MessageTemplateRenderError
            ) {
              throw new Error(
                `Expected message template render error event, got ${error.variant.type}`,
              );
            }
            expect(error.variant.error).not.toContain("1234");
          });
        });
      });
    });
  });

  describe("upsertMessageTemplate", () => {
    describe("when a message template is created in a second workspace with a re-used id", () => {
      let secondWorkspace: Workspace;
      beforeEach(async () => {
        secondWorkspace = await insert({
          table: dbWorkspace,
          values: {
            id: randomUUID(),
            name: randomUUID(),
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }).then(unwrap);
      });
      it("returns a unique constraint violation error", async () => {
        const id = randomUUID();
        const result = await upsertMessageTemplate({
          id,
          name: randomUUID(),
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "{% unsubscribe_link here %}.",
          } satisfies EmailTemplateResource,
        });
        expect(result.isOk()).toBe(true);
        const secondResult = await upsertMessageTemplate({
          id,
          name: randomUUID(),
          workspaceId: secondWorkspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "{% unsubscribe_link here %}.",
          } satisfies EmailTemplateResource,
        });
        const errorType = secondResult.isErr() && secondResult.error.type;
        expect(
          errorType,
          "second upsert should fail with unique constraint violation",
        ).toEqual(
          UpsertMessageTemplateValidationErrorType.UniqueConstraintViolation,
        );
      });
    });

    describe("when template type changes from low code to code", () => {
      it("should clear the draft when emailContentsType changes", async () => {
        const templateName = randomUUID();

        // Create a low code email template
        const initialResult = await upsertMessageTemplate({
          name: templateName,
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            emailContentsType: EmailContentsType.LowCode,
            body: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "Hello World",
                    },
                  ],
                },
              ],
            },
          },
        });
        expect(initialResult.isOk()).toBe(true);
        if (!initialResult.isOk()) return;

        // Add a draft to the template
        const draftResult = await upsertMessageTemplate({
          name: templateName,
          workspaceId: workspace.id,
          draft: {
            type: ChannelType.Email,
            from: "draft@company.com",
            subject: "Draft Subject",
            emailContentsType: EmailContentsType.LowCode,
            body: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "Draft Content",
                    },
                  ],
                },
              ],
            },
          },
        });
        expect(draftResult.isOk()).toBe(true);
        if (!draftResult.isOk()) return;

        // Verify draft exists
        expect(draftResult.value.draft).toBeDefined();

        // Change the template type to Code, which should clear the draft
        const typeChangeResult = await upsertMessageTemplate({
          name: templateName,
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello Code",
            body: "<html><body>Hello World</body></html>",
          },
        });
        expect(typeChangeResult.isOk()).toBe(true);
        if (!typeChangeResult.isOk()) return;

        // Verify draft is cleared
        expect(typeChangeResult.value.draft).toBeUndefined();
        if (typeChangeResult.value.definition?.type === ChannelType.Email) {
          expect(typeChangeResult.value.definition.from).toBe(
            "support@company.com",
          );
          expect(typeChangeResult.value.definition.subject).toBe("Hello Code");
        }
      });
    });

    describe("when template has identifierKey referencing non-existent user property", () => {
      it("should return an InvalidIdentifierKey error", async () => {
        const result = await upsertMessageTemplate({
          name: randomUUID(),
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "Test body",
            identifierKey: "nonExistentProperty",
          } satisfies EmailTemplateResource,
        });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.type).toEqual(
            UpsertMessageTemplateValidationErrorType.InvalidIdentifierKey,
          );
        }
      });

      it("should succeed when identifierKey references a valid user property", async () => {
        // First create a user property
        await insert({
          table: dbUserProperty,
          values: {
            id: randomUUID(),
            workspaceId: workspace.id,
            name: "managerEmail",
            definition: {
              type: UserPropertyDefinitionType.Trait,
              path: "managerEmail",
            },
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        });

        const result = await upsertMessageTemplate({
          name: randomUUID(),
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "Test body",
            identifierKey: "managerEmail",
          } satisfies EmailTemplateResource,
        });
        expect(result.isOk()).toBe(true);
      });

      it("should succeed when identifierKey is not specified (uses default)", async () => {
        const result = await upsertMessageTemplate({
          name: randomUUID(),
          workspaceId: workspace.id,
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello",
            body: "Test body",
          } satisfies EmailTemplateResource,
        });
        expect(result.isOk()).toBe(true);
      });
    });
  });

  describe("batchMessageUsers", () => {
    describe("when sending email messages to multiple users", () => {
      let template: MessageTemplate;
      let subscriptionGroup: SubscriptionGroup;

      beforeEach(async () => {
        ({ template, subscriptionGroup } = await setupEmailTemplate(workspace));

        // Set up email provider for the workspace
        await upsertEmailProvider({
          workspaceId: workspace.id,
          config: { type: EmailProviderType.Test },
          setDefault: true,
        });
      });

      it("queues messages for all users without claiming provider success", async () => {
        const users = [
          {
            id: "user1",
            properties: {
              email: "user1@test.com",
              firstName: "User1",
            },
          },
          {
            id: "user2",
            properties: {
              email: "user2@test.com",
              firstName: "User2",
            },
          },
        ];

        const result = await batchMessageUsers({
          workspaceId: workspace.id,
          templateId: template.id,
          subscriptionGroupId: subscriptionGroup.id,
          channel: ChannelType.Email,
          users,
        });

        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.type).toBe(
          BatchMessageUsersResultTypeEnum.Queued,
        );
        expect(result.results[0]?.userId).toBe("user1");
        expect(result.results[1]?.type).toBe(
          BatchMessageUsersResultTypeEnum.Queued,
        );
        expect(result.results[1]?.userId).toBe("user2");
      });

      it("should handle users with missing email identifiers", async () => {
        const users = [
          {
            id: "user1",
            properties: {
              firstName: "User1",
              // Missing email
            },
          },
        ];

        const result = await batchMessageUsers({
          workspaceId: workspace.id,
          templateId: template.id,
          subscriptionGroupId: subscriptionGroup.id,
          channel: ChannelType.Email,
          users,
        });

        expect(result.results).toHaveLength(1);
        expect(result.results[0]?.type).toBe(
          BatchMessageUsersResultTypeEnum.RetryableError,
        );
        expect(result.results[0]?.userId).toBe("user1");
      });

      it("should handle subscription group assignments when batching users", async () => {
        // This test verifies that the batched subscription group functionality is called
        // Even though we get "No segment found" errors in logs, the function should handle
        // this gracefully and not crash
        const users = [
          {
            id: "user1",
            properties: {
              email: "user1@test.com",
              firstName: "User1",
            },
          },
          {
            id: "user2",
            properties: {
              email: "user2@test.com",
              firstName: "User2",
            },
          },
        ];

        const result = await batchMessageUsers({
          workspaceId: workspace.id,
          templateId: template.id,
          subscriptionGroupId: subscriptionGroup.id,
          channel: ChannelType.Email,
          users,
        });

        // The key test here is that batchMessageUsers completes successfully
        // with a subscription group, proving our batched getSubscriptionGroupWithAssignments
        // is working correctly (even when segments aren't set up)
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.type).toBe(
          BatchMessageUsersResultTypeEnum.Queued,
        );
        expect(result.results[1]?.type).toBe(
          BatchMessageUsersResultTypeEnum.Queued,
        );
      });
    });
  });
  describe("when sending email with base64 encoded attachments", () => {
    let template: MessageTemplate;

    beforeEach(async () => {
      // First create the email provider
      await upsertEmailProvider({
        workspaceId: workspace.id,
        config: { type: EmailProviderType.Test },
        setDefault: true,
      });

      // Then create the template
      template = await insert({
        table: dbMessageTemplate,
        values: {
          id: randomUUID(),
          workspaceId: workspace.id,
          name: `template-${randomUUID()}`,
          updatedAt: new Date(),
          createdAt: new Date(),
          definition: {
            type: ChannelType.Email,
            from: "support@company.com",
            subject: "Hello with attachment",
            body: "<mjml><mj-body><mj-section><mj-column><mj-text>Please find the attached file.</mj-text></mj-column></mj-section></mj-body></mjml>",
            attachmentUserProperties: ["myFile"],
          } satisfies EmailTemplateResource,
        },
      }).then(unwrap);
    });

    it("should handle base64 encoded file attachments", async () => {
      const userId = 1234;
      const email = "test@email.com";

      // Sample base64 encoded file (a simple text file)
      const base64FileData = "SGVsbG8gV29ybGQ="; // "Hello World" in base64
      const attachmentFile: Base64EncodedFile = {
        type: AppFileType.Base64Encoded,
        name: "test.txt",
        mimeType: "text/plain",
        data: base64FileData,
      };

      const result = await renderQueuedEmail({
        workspaceId: workspace.id,
        templateId: template.id,
        messageTags: {
          workspaceId: workspace.id,
          templateId: template.id,
          runId: "run-id-1",
          messageId: randomUUID(),
        },
        userPropertyAssignments: {
          email,
          myFile: attachmentFile,
        },
        userId: userId.toString(),
        useDraft: false,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value.type).toBe(InternalEventType.MessageSent);
        if (result.value.type === InternalEventType.MessageSent) {
          expect(result.value.variant.type).toBe(ChannelType.Email);
          if (result.value.variant.type === ChannelType.Email) {
            expect(result.value.variant.attachments).toHaveLength(1);
            expect(result.value.variant.attachments?.[0]).toEqual({
              name: "test.txt",
              mimeType: "text/plain",
            });
          }
        }
      }
    });
  });

  describe("view-in-browser storage", () => {
    it("stores email body when blob storage is enabled", async () => {
      // Skip if blob storage is not enabled
      if (!config().enableBlobStorage) {
        return;
      }

      const template = unwrap(
        await insert({
          table: dbMessageTemplate,
          values: {
            id: randomUUID(),
            workspaceId: workspace.id,
            name: `template-${randomUUID()}`,
            definition: {
              type: ChannelType.Email,
              from: "support@company.com",
              subject: "Hello",
              body: "<p>View in browser: {% view_in_browser_url %}</p>",
            } satisfies EmailTemplateResource,
            updatedAt: new Date(),
            createdAt: new Date(),
          },
        }),
      );

      // Create ViewInBrowser secret
      await insert({
        table: dbSecret,
        values: {
          workspaceId: workspace.id,
          name: SecretNames.ViewInBrowser,
          value: "test-view-in-browser-secret",
        },
        doNothingOnConflict: true,
      });

      await upsertEmailProvider({
        workspaceId: workspace.id,
        config: { type: EmailProviderType.Test },
      });

      const messageId = randomUUID();
      const email = "test@email.com";
      const userId = randomUUID();

      const result = await renderQueuedEmail({
        workspaceId: workspace.id,
        templateId: template.id,
        messageTags: {
          workspaceId: workspace.id,
          templateId: template.id,
          runId: randomUUID(),
          nodeId: randomUUID(),
          messageId,
        },
        userPropertyAssignments: {
          id: userId,
          email,
        },
        userId,
        useDraft: false,
        providerOverride: EmailProviderType.SendGrid,
      });

      expect(result.isOk()).toBe(true);

      // Verify email was stored in blob storage
      const storedEmail = await getStoredEmailForViewInBrowser({
        workspaceId: workspace.id,
        messageId,
      });

      expect(storedEmail.isOk()).toBe(true);
      if (storedEmail.isOk()) {
        expect(storedEmail.value).toContain("View in browser:");
        expect(storedEmail.value).toContain("/api/public/view-in-browser");
      }
    });
  });
});
