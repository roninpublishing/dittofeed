import { randomUUID } from "crypto";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { pick, times } from "remeda";
import { v5 as uuidv5 } from "uuid";

import { getChartData, getJourneyEditorStats, getSummarizedData } from "./analysis";
import { submitBatch } from "./apps/batch";
import {
  getDeliveryBody,
  getDeliveryClicks,
  InvalidDeliveryClicksCursorError,
  getDeliveryOpens,
  InvalidDeliveryOpensCursorError,
  buildDeliveriesFile,
  parseSearchDeliveryRow,
  searchDeliveries,
  searchDeliveriesCount,
  SearchDeliveryRow,
} from "./deliveries";
import logger from "./logger";
import {
  BatchItem,
  ChannelType,
  EmailProviderType,
  EventType,
  InternalEventType,
  KnownBatchTrackData,
  MessageSendSuccess,
  MessageSendSuccessVariant,
} from "./types";
import { createWorkspace } from "./workspaces";

describe("deliveries", () => {
  let workspaceId: string;

  beforeEach(async () => {
    const workspace = unwrap(
      await createWorkspace({
        name: `test-workspace-${randomUUID()}`,
      }),
    );
    workspaceId = workspace.id;
  });

  describe("observed click history", () => {
    const firstAt = "2025-01-02T03:04:05.123Z";
    const latestAt = "2025-01-03T03:04:05.987Z";
    let userId: string;
    let messageId: string;
    let otherMessageId: string;
    let otherUserId: string;
    let otherWorkspaceId: string;
    let latestClick: BatchItem;

    function event(
      eventName: string,
      sendId: string,
      timestamp: string,
      properties: Record<string, unknown> = {},
      contactId = userId,
      eventId: string = randomUUID(),
    ): BatchItem {
      return {
        type: EventType.Track, event: eventName, userId: contactId,
        messageId: eventId, timestamp,
        properties: { messageId: sendId, ...properties },
      };
    }

    beforeEach(async () => {
      userId = randomUUID();
      otherUserId = randomUUID();
      messageId = randomUUID();
      otherMessageId = randomUUID();
      otherWorkspaceId = unwrap(await createWorkspace({ name: randomUUID() })).id;
      const sentProperties = {
        templateId: randomUUID(),
        variant: {
          type: ChannelType.Email, from: "sender@example.com",
          to: "reader@example.com", subject: "Click history", body: "body",
          provider: { type: EmailProviderType.Telnyx, messageId: "provider-send" },
        },
        // An ingested send payload cannot forge the computed summary.
        lastClickedAt: "2099-01-01T00:00:00.000Z", clickCount: 900,
      };
      latestClick = event(InternalEventType.EmailClicked, messageId, latestAt, {
        url: "https://example.com/latest", provider: EmailProviderType.Telnyx,
        providerMessageId: "provider-send", providerEventId: "provider-latest",
        ip: "192.0.2.1", user_agent: "scanner",
      });
      await submitBatch({
        workspaceId,
        data: { batch: [
          event(InternalEventType.MessageSent, messageId, "2025-01-01T00:00:00.000Z", sentProperties, userId, messageId),
          event(InternalEventType.MessageSent, otherMessageId, "2025-01-01T00:00:01.000Z", sentProperties, userId, otherMessageId),
          event(InternalEventType.MessageSent, messageId, "2025-01-01T00:00:02.000Z", sentProperties, otherUserId, messageId),
          latestClick,
          event(InternalEventType.EmailDelivered, messageId, "2025-01-04T00:00:00.000Z"),
          event(InternalEventType.EmailClicked, otherMessageId, "2025-01-05T00:00:00.000Z", { url: "https://example.com/other-send" }),
          event(InternalEventType.EmailClicked, messageId, "2025-01-06T00:00:00.000Z", { url: "https://example.com/other-user" }, otherUserId),
        ] },
      }, { processingTime: Date.parse("2025-02-01T00:00:00.000Z") });
      // Retry/reprojection with a different receipt time and a late older click.
      await submitBatch({ workspaceId, data: { batch: [
        latestClick,
        event(InternalEventType.EmailClicked, messageId, firstAt, { url: "https://example.com/first" }),
      ] } }, { processingTime: Date.parse("2025-02-02T00:00:00.000Z") });
      await submitBatch({ workspaceId: otherWorkspaceId, data: { batch: [
        event(InternalEventType.EmailClicked, messageId, "2025-01-07T00:00:00.000Z", { url: "https://example.com/other-workspace" }),
      ] } });
    });

    it("keeps max event time independent of later status, filters and tenant/contact/send scopes", async () => {
      const deliveries = await searchDeliveries({ workspaceId, userId, statuses: [InternalEventType.EmailDelivered] });
      expect(deliveries.items).toHaveLength(1);
      expect(deliveries.items[0]).toMatchObject({
        originMessageId: messageId, status: InternalEventType.EmailDelivered,
        lastClickedAt: latestAt, clickCount: 2,
      });
      const allDeliveries = await searchDeliveries({ workspaceId });
      expect(allDeliveries.items).toHaveLength(3);
      expect(allDeliveries.items.find((item) => item.userId === userId && item.originMessageId === otherMessageId)).toMatchObject({
        lastClickedAt: "2025-01-05T00:00:00.000Z", clickCount: 1,
      });
      expect(allDeliveries.items.find((item) => item.userId === otherUserId && item.originMessageId === messageId)).toMatchObject({
        lastClickedAt: "2025-01-06T00:00:00.000Z", clickCount: 1,
      });
      const history = await getDeliveryClicks({ workspaceId, userId, messageId });
      expect(history).toMatchObject({ workspaceId, userId, messageId, lastClickedAt: latestAt, clickCount: 2 });
      expect(history.items.map((item) => item.clickedAt)).toEqual([latestAt, firstAt]);
      expect(history.items[0]).toEqual({
        eventId: latestClick.messageId, clickedAt: latestAt,
        url: "https://example.com/latest", provider: EmailProviderType.Telnyx,
        providerMessageId: "provider-send", providerEventId: "provider-latest",
        classification: "observed_unqualified",
      });
      expect((await getDeliveryClicks({ workspaceId, userId, messageId: otherMessageId })).clickCount).toBe(1);
      expect((await getDeliveryClicks({ workspaceId, userId: otherUserId, messageId })).lastClickedAt).toBe("2025-01-06T00:00:00.000Z");
      expect((await getDeliveryClicks({ workspaceId: otherWorkspaceId, userId, messageId })).lastClickedAt).toBe("2025-01-07T00:00:00.000Z");
    });

    it("uses deterministic deduplicated keyset pages with stable summaries and scoped cursors", async () => {
      const first = await getDeliveryClicks({ workspaceId, userId, messageId, limit: 1 });
      expect(first.items.map((item) => item.clickedAt)).toEqual([latestAt]);
      expect(first.cursor).toBeDefined();
      const second = await getDeliveryClicks({ workspaceId, userId, messageId, limit: 1, cursor: first.cursor });
      expect(second.items.map((item) => item.clickedAt)).toEqual([firstAt]);
      expect(second).toMatchObject({ lastClickedAt: latestAt, clickCount: 2 });
      expect(second.cursor).toBeUndefined();
      await expect(getDeliveryClicks({ workspaceId, userId: otherUserId, messageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryClicksCursorError);
      await expect(getDeliveryClicks({ workspaceId: otherWorkspaceId, userId, messageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryClicksCursorError);
      await expect(getDeliveryClicks({ workspaceId, userId, messageId: otherMessageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryClicksCursorError);
      await expect(getDeliveryClicks({ workspaceId, userId, messageId, cursor: "not-json" })).rejects.toBeInstanceOf(InvalidDeliveryClicksCursorError);
    });

    it("preserves distinct equal-time links and native event IDs, including Unicode cursors", async () => {
      const tiedAt = "2025-01-08T00:00:00.123Z";
      const sharedId = randomUUID();
      const clicks = [
        event(InternalEventType.EmailClicked, messageId, tiedAt, { url: "https://example.com/é" }, userId, sharedId),
        event(InternalEventType.EmailClicked, messageId, tiedAt, { url: "https://example.com/a" }, userId, sharedId),
        event(InternalEventType.EmailClicked, messageId, tiedAt, { url: "https://example.com/a" }),
      ];
      await submitBatch({ workspaceId, data: { batch: [...clicks, ...clicks] } });
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await getDeliveryClicks({ workspaceId, userId, messageId, limit: 1, cursor });
        expect(page.clickCount).toBe(5);
        const item = page.items[0];
        expect(item).toBeDefined();
        ids.push(JSON.stringify([item?.eventId, item?.clickedAt, item?.url]));
        cursor = page.cursor;
      } while (cursor);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
    });

    it("returns null and zero, never an epoch, for a send without observations", async () => {
      const emptyId = randomUUID();
      await submitBatch({ workspaceId, data: { batch: [
        event(InternalEventType.MessageSent, emptyId, "2025-01-09T00:00:00.000Z", {
          templateId: randomUUID(), variant: {
            type: ChannelType.Email, from: "sender@example.com", to: "reader@example.com",
            subject: "No clicks", body: "body", provider: { type: EmailProviderType.Test },
          },
        }, userId, emptyId),
      ] } });
      const deliveries = await searchDeliveries({ workspaceId, userId });
      expect(deliveries.items.find((item) => item.originMessageId === emptyId)).toMatchObject({ lastClickedAt: null, clickCount: 0 });
      expect(await getDeliveryClicks({ workspaceId, userId, messageId: emptyId })).toEqual({
        workspaceId, userId, messageId: emptyId, lastClickedAt: null, clickCount: 0, items: [],
      });
    });
  });

  describe("observed open history", () => {
    const firstAt = "2025-01-02T03:04:05.123Z";
    const latestAt = "2025-01-03T03:04:05.987Z";
    let userId: string;
    let messageId: string;
    let otherMessageId: string;
    let otherUserId: string;
    let otherWorkspaceId: string;
    let latestOpen: BatchItem;

    function event(
      eventName: string,
      sendId: string,
      timestamp: string,
      properties: Record<string, unknown> = {},
      contactId = userId,
      eventId: string = randomUUID(),
    ): BatchItem {
      return {
        type: EventType.Track, event: eventName, userId: contactId,
        messageId: eventId, timestamp,
        properties: { messageId: sendId, ...properties },
      };
    }

    beforeEach(async () => {
      userId = randomUUID();
      otherUserId = randomUUID();
      messageId = randomUUID();
      otherMessageId = randomUUID();
      otherWorkspaceId = unwrap(await createWorkspace({ name: randomUUID() })).id;
      const sentProperties = {
        templateId: randomUUID(),
        variant: {
          type: ChannelType.Email, from: "sender@example.com",
          to: "reader@example.com", subject: "Open history", body: "body",
          provider: { type: EmailProviderType.Telnyx, messageId: "provider-send" },
        },
        // An ingested send payload cannot forge the computed summary.
        lastOpenedAt: "2099-01-01T00:00:00.000Z", openCount: 900,
      };
      latestOpen = event(InternalEventType.EmailOpened, messageId, latestAt, {
        evidenceSource: "provider", provider: EmailProviderType.Telnyx,
        providerMessageId: "provider-send", providerEventId: "provider-latest",
        ip: "192.0.2.1", user_agent: "scanner",
      });
      await submitBatch({
        workspaceId,
        data: { batch: [
          event(InternalEventType.MessageSent, messageId, "2025-01-01T00:00:00.000Z", sentProperties, userId, messageId),
          event(InternalEventType.MessageSent, otherMessageId, "2025-01-01T00:00:01.000Z", sentProperties, userId, otherMessageId),
          event(InternalEventType.MessageSent, messageId, "2025-01-01T00:00:02.000Z", sentProperties, otherUserId, messageId),
          latestOpen,
          event(InternalEventType.EmailDelivered, messageId, "2025-01-04T00:00:00.000Z"),
          event(InternalEventType.EmailOpened, otherMessageId, "2025-01-05T00:00:00.000Z", { url: "https://example.com/other-send" }),
          event(InternalEventType.EmailOpened, messageId, "2025-01-06T00:00:00.000Z", { url: "https://example.com/other-user" }, otherUserId),
        ] },
      }, { processingTime: Date.parse("2025-02-01T00:00:00.000Z") });
      // Retry/reprojection with a different receipt time and a late older open.
      await submitBatch({ workspaceId, data: { batch: [
        latestOpen,
        event(InternalEventType.EmailOpened, messageId, firstAt, { url: "https://example.com/first" }),
      ] } }, { processingTime: Date.parse("2025-02-02T00:00:00.000Z") });
      await submitBatch({ workspaceId: otherWorkspaceId, data: { batch: [
        event(InternalEventType.EmailOpened, messageId, "2025-01-07T00:00:00.000Z", { url: "https://example.com/other-workspace" }),
      ] } });
    });

    it("keeps max event time independent of later status, filters and tenant/contact/send scopes", async () => {
      const deliveries = await searchDeliveries({ workspaceId, userId, statuses: [InternalEventType.EmailDelivered] });
      expect(deliveries.items).toHaveLength(1);
      expect(deliveries.items[0]).toMatchObject({
        originMessageId: messageId, status: InternalEventType.EmailDelivered,
        lastOpenedAt: latestAt, openCount: 2,
      });
      const allDeliveries = await searchDeliveries({ workspaceId });
      expect(allDeliveries.items).toHaveLength(3);
      expect(allDeliveries.items.find((item) => item.userId === userId && item.originMessageId === otherMessageId)).toMatchObject({
        lastOpenedAt: "2025-01-05T00:00:00.000Z", openCount: 1,
      });
      expect(allDeliveries.items.find((item) => item.userId === otherUserId && item.originMessageId === messageId)).toMatchObject({
        lastOpenedAt: "2025-01-06T00:00:00.000Z", openCount: 1,
      });
      const history = await getDeliveryOpens({ workspaceId, userId, messageId });
      expect(history).toMatchObject({ workspaceId, userId, messageId, lastOpenedAt: latestAt, openCount: 2 });
      expect(history.items.map((item) => item.openedAt)).toEqual([latestAt, firstAt]);
      expect(history.items[0]).toEqual({
        eventId: latestOpen.messageId, openedAt: latestAt,
        evidenceSource: "provider", provider: EmailProviderType.Telnyx,
        providerMessageId: "provider-send", providerEventId: "provider-latest",
        classification: "observed_unqualified",
      });
      expect((await getDeliveryOpens({ workspaceId, userId, messageId: otherMessageId })).openCount).toBe(1);
      expect((await getDeliveryOpens({ workspaceId, userId: otherUserId, messageId })).lastOpenedAt).toBe("2025-01-06T00:00:00.000Z");
      expect((await getDeliveryOpens({ workspaceId: otherWorkspaceId, userId, messageId })).lastOpenedAt).toBe("2025-01-07T00:00:00.000Z");
    });

    it("uses deterministic deduplicated keyset pages with stable summaries and scoped cursors", async () => {
      const first = await getDeliveryOpens({ workspaceId, userId, messageId, limit: 1 });
      expect(first.items.map((item) => item.openedAt)).toEqual([latestAt]);
      expect(first.cursor).toBeDefined();
      const second = await getDeliveryOpens({ workspaceId, userId, messageId, limit: 1, cursor: first.cursor });
      expect(second.items.map((item) => item.openedAt)).toEqual([firstAt]);
      expect(second).toMatchObject({ lastOpenedAt: latestAt, openCount: 2 });
      expect(second.cursor).toBeUndefined();
      await expect(getDeliveryOpens({ workspaceId, userId: otherUserId, messageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryOpensCursorError);
      await expect(getDeliveryOpens({ workspaceId: otherWorkspaceId, userId, messageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryOpensCursorError);
      await expect(getDeliveryOpens({ workspaceId, userId, messageId: otherMessageId, cursor: first.cursor })).rejects.toBeInstanceOf(InvalidDeliveryOpensCursorError);
      await expect(getDeliveryOpens({ workspaceId, userId, messageId, cursor: "not-json" })).rejects.toBeInstanceOf(InvalidDeliveryOpensCursorError);
    });

    it("deduplicates equal-time observations by native identity rather than URL", async () => {
      const tiedAt = "2025-01-08T00:00:00.123Z";
      const sharedId = randomUUID();
      const opens = [
        event(InternalEventType.EmailOpened, messageId, tiedAt, { url: "https://example.com/é" }, userId, sharedId),
        event(InternalEventType.EmailOpened, messageId, tiedAt, { url: "https://example.com/a" }, userId, sharedId),
        event(InternalEventType.EmailOpened, messageId, tiedAt, { url: "https://example.com/a" }),
      ];
      await submitBatch({ workspaceId, data: { batch: [...opens, ...opens] } });
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await getDeliveryOpens({ workspaceId, userId, messageId, limit: 1, cursor });
        expect(page.openCount).toBe(4);
        const item = page.items[0];
        expect(item).toBeDefined();
        ids.push(JSON.stringify([item?.eventId, item?.openedAt, item?.evidenceSource]));
        cursor = page.cursor;
      } while (cursor);
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
    });

    it("keeps live keyset pages stable as newer opens arrive and exposes CSV summaries", async () => {
      const first = await getDeliveryOpens({ workspaceId, userId, messageId, limit: 1 });
      const observedAt = "2025-01-10T00:00:00.000Z";
      const evidenceId = randomUUID();
      await submitBatch({ workspaceId, data: { batch: [
        event(InternalEventType.EmailOpened, messageId, observedAt, {
          evidenceSource: "owned_pixel", evidenceId, headers: { secret: "not-for-history" },
        }),
      ] } });
      const second = await getDeliveryOpens({ workspaceId, userId, messageId, limit: 1, cursor: first.cursor });
      expect(second.items.map((item) => item.openedAt)).toEqual([firstAt]);
      expect(second).toMatchObject({ lastOpenedAt: observedAt, openCount: 3 });
      const history = await getDeliveryOpens({ workspaceId, userId, messageId });
      expect(history.items[0]).toMatchObject({ evidenceSource: "owned_pixel", evidenceId });
      expect(history.items[0]).not.toHaveProperty("headers");
      const csv = await buildDeliveriesFile({ workspaceId, userId });
      expect(csv.fileContent).toContain("lastOpenedAt,openCount");
      expect(csv.fileContent).toContain(`${observedAt},3`);
    });

    it("returns null and zero, never an epoch, for a send without observations", async () => {
      const emptyId = randomUUID();
      await submitBatch({ workspaceId, data: { batch: [
        event(InternalEventType.MessageSent, emptyId, "2025-01-09T00:00:00.000Z", {
          templateId: randomUUID(), variant: {
            type: ChannelType.Email, from: "sender@example.com", to: "reader@example.com",
            subject: "No opens", body: "body", provider: { type: EmailProviderType.Test },
          },
        }, userId, emptyId),
        event(InternalEventType.EmailClicked, emptyId, "2025-01-10T00:00:00.000Z"),
      ] } });
      const deliveries = await searchDeliveries({ workspaceId, userId });
      expect(deliveries.items.find((item) => item.originMessageId === emptyId)).toMatchObject({ lastOpenedAt: null, openCount: 0 });
      expect(await getDeliveryOpens({ workspaceId, userId, messageId: emptyId })).toEqual({
        workspaceId, userId, messageId: emptyId, lastOpenedAt: null, openCount: 0, items: [],
      });
    });
  });
  describe("getDeliveryBody", () => {
    describe("when submitting a batch of events containing a hidden track event", () => {
      let messageId: string;
      let templateId: string;
      let userId: string;

      beforeEach(async () => {
        messageId = randomUUID();
        templateId = randomUUID();
        userId = randomUUID();
        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        await submitBatch({
          workspaceId,
          data: {
            context: {
              hidden: true,
            },
            batch: [
              {
                userId,
                timestamp: new Date().toISOString(),
                type: EventType.Track,
                messageId,
                event: "my-triggering-event",
              },
              {
                userId,
                timestamp: new Date().toISOString(),
                type: EventType.Track,
                messageId: randomUUID(),
                event: InternalEventType.MessageSent,
                properties: {
                  workspaceId,
                  journeyId: randomUUID(),
                  nodeId: randomUUID(),
                  runId: randomUUID(),
                  messageId: randomUUID(),
                  templateId,
                  triggeringMessageId: messageId,
                  ...messageSentEvent,
                },
              },
            ],
          },
        });
      });
      it("returns a delivery", async () => {
        const delivery = await getDeliveryBody({
          workspaceId,
          triggeringMessageId: messageId,
          userId,
          templateId,
        });
        expect(delivery).not.toBeNull();
      });
    });
  });
  describe("searchDeliveries", () => {
    describe("when deliveries are duplicated", () => {
      beforeEach(async () => {
        const messageSentEventProperties: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        const event: BatchItem = {
          userId: randomUUID(),
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            messageId: randomUUID(),
            templateId: randomUUID(),
            ...messageSentEventProperties,
          },
        };

        await submitBatch(
          {
            workspaceId,
            data: {
              // submit same event twice
              batch: [event, event],
            },
          },
          {
            processingTime: Date.now(),
          },
        );
      });
      it("deduplicates the events", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
      });
    });
    describe("when the original sent message includes a triggeringMessageId", () => {
      let triggeringMessageId: string;
      beforeEach(async () => {
        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        triggeringMessageId = randomUUID();

        const events: BatchItem[] = [
          {
            userId: randomUUID(),
            timestamp: new Date(Date.now() - 2000).toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              triggeringMessageId,
              ...messageSentEvent,
            },
          },
        ];
        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });

      it("returns the correct triggeringMessageId", async () => {
        const deliveries = await searchDeliveries({ workspaceId });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.triggeringMessageId).toEqual(
          triggeringMessageId,
        );
      });
    });

    describe("when filtering by triggeringProperties", () => {
      let userId: string;
      let triggeringMessageId1: string;
      let triggeringMessageId2: string;
      let triggeringMessageId3: string;
      let triggeringMessageId4: string;
      let triggeredMessageId1: string;
      let triggeredMessageId2: string;
      let triggeredMessageId3: string;
      let triggeredMessageId4: string;
      const triggeringPropsToFilter = [
        { key: "fooBar", value: 1 },
        // doesn't match
        { key: "fooBar", value: 1000 },
        { key: "baz", value: "hello" },
      ];
      const triggeringEventName = "USER_TRIGGERED_MESSAGE";

      beforeEach(async () => {
        userId = randomUUID();
        triggeringMessageId1 = randomUUID();
        triggeringMessageId2 = randomUUID();
        triggeringMessageId3 = randomUUID();
        triggeringMessageId4 = randomUUID();
        triggeredMessageId1 = randomUUID();
        triggeredMessageId2 = randomUUID();
        triggeredMessageId3 = randomUUID();
        triggeredMessageId4 = randomUUID();

        const triggeringEventBase: Pick<
          KnownBatchTrackData,
          "userId" | "timestamp" | "type" | "event" | "properties"
        > = {
          userId,
          timestamp: new Date(Date.now() - 10000).toISOString(),
          type: EventType.Track,
          event: triggeringEventName, // Arbitrary triggering event
          properties: {
            workspaceId,
          },
        };

        const triggeredEventBase: Pick<
          KnownBatchTrackData,
          "userId" | "timestamp" | "type" | "event" | "properties"
        > = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            variant: {
              type: ChannelType.Email,
              from: "triggered@email.com",
              to: "user@email.com",
              subject: "triggered",
              body: "triggered",
              provider: { type: EmailProviderType.SendGrid },
            },
          },
        };

        const events: BatchItem[] = [
          // Triggering event 1: Matches all properties
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId1,
            properties: {
              ...triggeringEventBase.properties,
              fooBar: 1,
              baz: "hello",
              extra: "should be ignored",
            },
          },
          // Triggering event 2: Does not match properties
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId2,
            properties: {
              ...triggeringEventBase.properties,
              fooBar: 2, // different value
              baz: "world", // different value
            },
          },
          // Triggering event 3: Matches some but not all properties
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId3,
            properties: {
              ...triggeringEventBase.properties,
              fooBar: 1, // matches
              baz: "different", // does not match
            },
          },
          // Triggering event 4: Matches array property and string property
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId4,
            properties: {
              ...triggeringEventBase.properties,
              fooBar: [1, 2, 3], // contains matching value
              baz: "hello", // matches
            },
          },
          // Triggered event 1: Triggered by event 1 (should match)
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId1,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId1,
              triggeringMessageId: triggeringMessageId1, // Link to triggering event 1
            },
          },
          // Triggered event 2: Triggered by event 2 (should not match)
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId2,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId2,
              triggeringMessageId: triggeringMessageId2, // Link to triggering event 2
            },
          },
          // Triggered event 3: Triggered by event 3 (should not match)
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId3,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId3,
              triggeringMessageId: triggeringMessageId3, // Link to triggering event 3
            },
          },
          // Triggered event 4: Triggered by event 4 (should match)
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId4,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId4,
              triggeringMessageId: triggeringMessageId4, // Link to triggering event 4
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });

      it("returns only deliveries triggered by messages with matching properties", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: triggeringPropsToFilter,
          limit: 10,
        });

        expect(deliveries.items).toHaveLength(2);

        const returnedTriggeringIds = deliveries.items.map(
          (d) => d.triggeringMessageId,
        );
        expect(returnedTriggeringIds).toContain(triggeringMessageId1);
        expect(returnedTriggeringIds).toContain(triggeringMessageId4);
        expect(returnedTriggeringIds).not.toContain(triggeringMessageId2);
        expect(returnedTriggeringIds).not.toContain(triggeringMessageId3);

        const returnedMessageIds = deliveries.items.map(
          (d) => d.originMessageId,
        );
        expect(returnedMessageIds).toContain(triggeredMessageId1);
        expect(returnedMessageIds).toContain(triggeredMessageId4);
      });

      it("matches individual items within array properties", async () => {
        userId = randomUUID();
        triggeringMessageId1 = randomUUID();
        triggeringMessageId2 = randomUUID();
        triggeredMessageId1 = randomUUID();
        triggeredMessageId2 = randomUUID();

        const triggeringEventBase: Pick<
          KnownBatchTrackData,
          "userId" | "timestamp" | "type" | "event" | "properties"
        > = {
          userId,
          timestamp: new Date(Date.now() - 10000).toISOString(),
          type: EventType.Track,
          event: "ARRAY_TEST_EVENT",
          properties: {
            workspaceId,
          },
        };

        const triggeredEventBase: Pick<
          KnownBatchTrackData,
          "userId" | "timestamp" | "type" | "event" | "properties"
        > = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            variant: {
              type: ChannelType.Email,
              from: "test@email.com",
              to: "user@email.com",
              subject: "test",
              body: "test",
              provider: { type: EmailProviderType.SendGrid },
            },
          },
        };

        const events: BatchItem[] = [
          // Triggering event 1: Has array property with matching value
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId1,
            properties: {
              ...triggeringEventBase.properties,
              students: [1, 2, 3],
              course: "math",
            },
          },
          // Triggering event 2: Has array property without matching value
          {
            ...triggeringEventBase,
            messageId: triggeringMessageId2,
            properties: {
              ...triggeringEventBase.properties,
              students: [4, 5, 6],
              course: "science",
            },
          },
          // Triggered event 1: Should match because triggering event has array containing 2
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId1,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId1,
              triggeringMessageId: triggeringMessageId1,
            },
          },
          // Triggered event 2: Should not match because triggering event array doesn't contain 2
          {
            ...triggeredEventBase,
            messageId: triggeredMessageId2,
            properties: {
              ...triggeredEventBase.properties,
              messageId: triggeredMessageId2,
              triggeringMessageId: triggeringMessageId2,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });

        let deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: [{ key: "students", value: 2 }],
          limit: 10,
        });

        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.triggeringMessageId).toEqual(
          triggeringMessageId1,
        );
        expect(deliveries.items[0]?.originMessageId).toEqual(
          triggeredMessageId1,
        );

        // FIXME why not failing?
        deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: [{ key: "students", value: "2" }],
          limit: 10,
        });

        expect(deliveries.items, "should also match string value").toHaveLength(
          1,
        );
        expect(deliveries.items[0]?.triggeringMessageId).toEqual(
          triggeringMessageId1,
        );
        expect(deliveries.items[0]?.originMessageId).toEqual(
          triggeredMessageId1,
        );
      });

      it("matches numeric array when filter value is a string for triggeringProperties (studentIds)", async () => {
        const userIdLocal = randomUUID();
        const triggeringMessageIdLocal = randomUUID();
        const triggeredMessageIdLocal = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: { type: EmailProviderType.SendGrid },
          },
        };

        const events: BatchItem[] = [
          // Triggering event with numeric array
          {
            userId: userIdLocal,
            timestamp: new Date(Date.now() - 1000).toISOString(),
            type: EventType.Track,
            messageId: triggeringMessageIdLocal,
            event: "USER_TRIGGERED_STUDENT_EVENT",
            properties: {
              workspaceId,
              studentIds: [741207],
            },
          },
          // Triggered delivery referencing the triggering event
          {
            userId: userIdLocal,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: triggeredMessageIdLocal,
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              templateId: randomUUID(),
              messageId: triggeredMessageIdLocal,
              triggeringMessageId: triggeringMessageIdLocal,
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: { batch: events },
        });

        const deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: [{ key: "studentIds", value: "741207" }],
          limit: 10,
        });

        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.triggeringMessageId).toEqual(
          triggeringMessageIdLocal,
        );
        expect(deliveries.items[0]?.originMessageId).toEqual(
          triggeredMessageIdLocal,
        );
      });

      it("matches numeric scalar when filter value is a string for triggeringProperties (studentId)", async () => {
        const userIdLocal = randomUUID();
        const triggeringMessageIdLocal = randomUUID();
        const triggeredMessageIdLocal = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: { type: EmailProviderType.SendGrid },
          },
        };

        const events: BatchItem[] = [
          // Triggering event with numeric scalar
          {
            userId: userIdLocal,
            timestamp: new Date(Date.now() - 1000).toISOString(),
            type: EventType.Track,
            messageId: triggeringMessageIdLocal,
            event: "USER_TRIGGERED_STUDENT_EVENT",
            properties: {
              workspaceId,
              studentId: 741207,
            },
          },
          // Triggered delivery referencing the triggering event
          {
            userId: userIdLocal,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: triggeredMessageIdLocal,
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              templateId: randomUUID(),
              messageId: triggeredMessageIdLocal,
              triggeringMessageId: triggeringMessageIdLocal,
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: { batch: events },
        });

        const deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: [{ key: "studentId", value: "741207" }],
          limit: 10,
        });

        // Expecting a semantic match, but current implementation likely fails
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.triggeringMessageId).toEqual(
          triggeringMessageIdLocal,
        );
        expect(deliveries.items[0]?.originMessageId).toEqual(
          triggeredMessageIdLocal,
        );
      });

      it("does not match context when only triggeringProperties are provided and no triggering_message_id", async () => {
        const userIdLocal = randomUUID();
        const messageIdLocal = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: { type: EmailProviderType.SendGrid },
          },
        };

        // Create a MessageSent without triggeringMessageId, but with matching context
        const events: BatchItem[] = [
          {
            userId: userIdLocal,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: messageIdLocal,
            event: InternalEventType.MessageSent,
            context: {
              studentIds: [741207],
            },
            properties: {
              workspaceId,
              templateId: randomUUID(),
              messageId: messageIdLocal,
              // NOTE: intentionally no triggeringMessageId
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: { batch: events },
        });

        // User filters by triggeringProperties only. We should NOT match context; a join to the
        // triggering event is required to match triggering properties, and it's missing here.
        const deliveries = await searchDeliveries({
          workspaceId,
          triggeringProperties: [{ key: "studentIds", value: "741207" }],
          limit: 10,
        });

        expect(deliveries.items).toHaveLength(0);
      });
    });

    describe("with anonymous users", () => {
      let anonymousId: string;
      let userId: string;

      beforeEach(async () => {
        anonymousId = randomUUID();
        userId = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        const events: BatchItem[] = [
          // message sent events for users
          {
            userId,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            anonymousId,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("marks the user as anonymous", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
        });
        expect(deliveries.items).toHaveLength(2);
        expect(deliveries.items.find((d) => d.userId === anonymousId)).toEqual(
          expect.objectContaining({
            userId: anonymousId,
            isAnonymous: true,
          }),
        );
        expect(deliveries.items.find((d) => d.userId === userId)).toEqual(
          expect.objectContaining({
            userId,
          }),
        );
        expect(
          deliveries.items.find((d) => d.userId === userId)?.isAnonymous,
        ).toBeUndefined();
      });
    });

    describe("with two different messages from the same journey", () => {
      beforeEach(async () => {
        const userId = randomUUID();
        const now = new Date();

        function generateEvent({
          offset,
          event,
          properties,
          messageId,
        }: {
          offset: number;
          event: string;
          properties: Record<string, unknown>;
          messageId?: string;
        }): BatchItem {
          return {
            userId,
            timestamp: new Date(now.getTime() + offset).toISOString(),
            type: EventType.Track,
            messageId: messageId ?? randomUUID(),
            event,
            properties: {
              ...properties,
            },
          };
        }

        const journeyId = randomUUID();
        const nodeId1 = randomUUID();
        const nodeId2 = randomUUID();
        const nodeId3 = randomUUID();
        const runId = randomUUID();
        const templateId1 = randomUUID();
        const templateId2 = randomUUID();
        const templateId3 = randomUUID();
        const messageId1 = randomUUID();
        const messageId2 = randomUUID();
        const messageId3 = randomUUID();

        const node1Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId1,
          runId,
          templateId: templateId1,
          messageId: messageId1,
        };

        const node2Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId2,
          runId,
          templateId: templateId2,
          messageId: messageId2,
        };

        const node3Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId3,
          runId,
          templateId: templateId3,
          messageId: messageId3,
        };

        const messageSentEvent1: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body1",
            subject: "subject1",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        const messageSentEvent2: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body2",
            subject: "subject2",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        // past format form backwards compatibility
        const messageSentEvent3 = {
          channel: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body2",
          subject: "subject2",
        };

        // Submit email events
        const events: BatchItem[] = [
          generateEvent({
            offset: 0,
            event: InternalEventType.MessageSent,
            messageId: messageId1,
            properties: {
              ...pick(node1Properties, [
                "journeyId",
                "nodeId",
                "templateId",
                "runId",
              ]),
              ...messageSentEvent1,
            },
          }),
          generateEvent({
            offset: 10,
            event: InternalEventType.EmailDelivered,
            properties: node1Properties,
          }),
          generateEvent({
            offset: 20,
            event: InternalEventType.EmailOpened,
            properties: node1Properties,
          }),
          generateEvent({
            offset: 10,
            event: InternalEventType.MessageSent,
            messageId: messageId2,
            properties: {
              ...pick(node2Properties, [
                "journeyId",
                "nodeId",
                "templateId",
                "runId",
              ]),
              ...messageSentEvent2,
            },
          }),
          generateEvent({
            offset: 20,
            event: InternalEventType.EmailBounced,
            properties: node2Properties,
          }),
          // check that backwards compatible
          generateEvent({
            offset: 40,
            event: InternalEventType.MessageSent,
            messageId: messageId3,
            properties: {
              ...pick(node3Properties, [
                "journeyId",
                "nodeId",
                "templateId",
                "runId",
              ]),
              ...messageSentEvent3,
            },
          }),
        ];
        logger().info({ events }, "events");

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });

      it("returns the correct email events", async () => {
        const deliveries = await searchDeliveries({ workspaceId });
        expect(deliveries.items).toHaveLength(3);
        expect(deliveries.items.map((d) => d.status)).toEqual([
          InternalEventType.MessageSent,
          InternalEventType.EmailBounced,
          InternalEventType.EmailOpened,
        ]);
      });
    });

    describe("when searching by status", () => {
      beforeEach(async () => {
        const userId = randomUUID();
        const now = new Date();

        function generateEvent({
          offset,
          event,
          properties,
          messageId,
        }: {
          offset: number;
          event: string;
          properties: Record<string, unknown>;
          messageId?: string;
        }): BatchItem {
          return {
            userId,
            timestamp: new Date(now.getTime() + offset).toISOString(),
            type: EventType.Track,
            messageId: messageId ?? randomUUID(),
            event,
            properties: {
              ...properties,
            },
          };
        }

        const journeyId = randomUUID();
        const nodeId1 = randomUUID();
        const nodeId2 = randomUUID();
        const nodeId3 = randomUUID();
        const runId = randomUUID();
        const templateId1 = randomUUID();
        const templateId2 = randomUUID();
        const templateId3 = randomUUID();
        const messageId1 = randomUUID();
        const messageId2 = randomUUID();
        const messageId3 = randomUUID();

        const node1Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId1,
          runId,
          templateId: templateId1,
          messageId: messageId1,
        };

        const node2Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId2,
          runId,
          templateId: templateId2,
          messageId: messageId2,
        };

        const node3Properties = {
          workspaceId,
          journeyId,
          nodeId: nodeId3,
          runId,
          templateId: templateId3,
          messageId: messageId3,
        };

        const messageSentEvent1: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body1",
            subject: "subject1",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        const messageSentEvent2: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body2",
            subject: "subject2",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        // past format form backwards compatibility
        const messageSentEvent3 = {
          channel: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body2",
          subject: "subject2",
        };

        // Submit email events
        const events: BatchItem[] = [
          generateEvent({
            offset: 0,
            event: InternalEventType.MessageSent,
            messageId: messageId1,
            properties: {
              ...node1Properties,
              ...messageSentEvent1,
            },
          }),
          generateEvent({
            offset: 10,
            event: InternalEventType.EmailDelivered,
            properties: node1Properties,
          }),
          generateEvent({
            offset: 20,
            event: InternalEventType.EmailOpened,
            properties: node1Properties,
          }),
          generateEvent({
            offset: 10,
            event: InternalEventType.MessageSent,
            messageId: messageId2,
            properties: {
              ...node2Properties,
              ...messageSentEvent2,
            },
          }),
          generateEvent({
            offset: 20,
            event: InternalEventType.EmailBounced,
            properties: node2Properties,
          }),
          // check that backwards compatible
          generateEvent({
            offset: 40,
            event: InternalEventType.MessageSent,
            messageId: messageId3,
            properties: {
              ...node3Properties,
              ...messageSentEvent3,
            },
          }),
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });

      it("returns the correct email events", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          statuses: [
            InternalEventType.MessageSent,
            InternalEventType.EmailBounced,
          ],
        });
        expect(deliveries.items).toHaveLength(2);
        expect(deliveries.items.map((d) => d.status)).toEqual([
          InternalEventType.MessageSent,
          InternalEventType.EmailBounced,
        ]);
      });
    });

    describe("when filtering by user id", () => {
      let userId: string;
      beforeEach(async () => {
        userId = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        const events: BatchItem[] = [
          {
            userId,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          userId,
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.userId).toEqual(userId);
      });
    });

    describe("when filtering by multiple user ids", () => {
      let userId1: string;
      let userId2: string;
      let userId: string[];
      beforeEach(async () => {
        userId1 = randomUUID();
        userId2 = randomUUID();
        userId = [userId1, userId2];

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        const events: BatchItem[] = [
          {
            userId: userId1,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: userId2,
            timestamp: new Date(Date.now() - 1000).toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },

          {
            userId: randomUUID(),
            timestamp: new Date(Date.now() - 2000).toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          userId,
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(2);
        expect(deliveries.items[0]?.userId).toEqual(userId1);
        expect(deliveries.items[1]?.userId).toEqual(userId2);
      });
    });

    describe("when filtering by broadcast id for broadcasts v2", () => {
      let broadcastId: string;
      beforeEach(async () => {
        broadcastId = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        const events: BatchItem[] = [
          {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              broadcastId,
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              broadcastId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          broadcastId,
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.broadcastId).toEqual(broadcastId);
      });
    });

    describe("when filtering by journey id", () => {
      let journeyId: string;
      beforeEach(async () => {
        journeyId = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };
        const events: BatchItem[] = [
          {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId,
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          journeyId,
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.journeyId).toEqual(journeyId);
      });
    });

    describe("when filtering by group id", () => {
      describe("when only a subset of groups are provided", () => {
        let groupId1: string;
        let groupId2: string;
        let userId1: string;
        let userId2: string;
        let userId3: string;
        beforeEach(async () => {
          groupId1 = "group-1";
          groupId2 = "group-2";
          userId1 = "user-1";
          userId2 = "user-2";
          userId3 = "user-3";

          const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "test-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          };

          const events: BatchItem[] = [
            // message sent events for users
            {
              userId: userId1,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            {
              userId: userId2,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            {
              userId: userId3,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            // group assignments
            {
              userId: userId1,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId1,
            },
            {
              userId: userId2,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId2,
            },
          ];

          await submitBatch({
            workspaceId,
            data: {
              batch: events,
            },
          });
        });

        it("only shows users in the group", async () => {
          const deliveries = await searchDeliveries({
            workspaceId,
            groupId: [groupId1, groupId2],
            limit: 10,
          });
          expect(deliveries.items).toHaveLength(2);
          expect(deliveries.items.map((d) => d.userId)).toContain(userId1);
          expect(deliveries.items.map((d) => d.userId)).toContain(userId2);
          expect(deliveries.items.map((d) => d.userId)).not.toContain(userId3);
        });
      });
      describe("when a groups users are partly overlapping but only one group is provided", () => {
        let groupId1: string;
        let groupId2: string;
        let userId1: string;
        let userId2: string;
        let userId3: string;

        beforeEach(async () => {
          groupId1 = "group-1";
          groupId2 = "group-2";
          userId1 = "user-1";
          userId2 = "user-2";
          userId3 = "user-3";

          const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "test-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          };

          const events: BatchItem[] = [
            // message sent events for users
            {
              userId: userId1,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            {
              userId: userId2,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            {
              userId: userId3,
              timestamp: new Date().toISOString(),
              type: EventType.Track,
              messageId: randomUUID(),
              event: InternalEventType.MessageSent,
              properties: {
                workspaceId,
                journeyId: randomUUID(),
                nodeId: randomUUID(),
                runId: randomUUID(),
                templateId: randomUUID(),
                messageId: randomUUID(),
                ...messageSentEvent,
              },
            },
            // group assignments
            {
              userId: userId1,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId1,
            },
            {
              userId: userId2,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId2,
            },
            {
              userId: userId3,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId1,
            },
            {
              userId: userId3,
              timestamp: new Date().toISOString(),
              type: EventType.Group,
              messageId: randomUUID(),
              groupId: groupId2,
            },
          ];

          await submitBatch({
            workspaceId,
            data: {
              batch: events,
            },
          });
        });
        it("only shows users in the group", async () => {
          const deliveries = await searchDeliveries({
            workspaceId,
            groupId: [groupId1],
            limit: 10,
          });
          expect(deliveries.items).toHaveLength(2);
          expect(deliveries.items.map((d) => d.userId)).toContain(userId1);
          expect(deliveries.items.map((d) => d.userId)).toContain(userId3);
          expect(deliveries.items.map((d) => d.userId)).not.toContain(userId2);
        });
      });
    });

    describe("when filtering by channel", () => {
      let channel: ChannelType;
      beforeEach(async () => {
        channel = ChannelType.Email;

        const messageSentEvents: Omit<MessageSendSuccess, "type">[] = [
          {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "test-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          },
          {
            variant: {
              type: ChannelType.Webhook,
              to: "https://example.com/events",
              request: {},
              response: { status: 200 },
            },
          },
        ];
        const events: BatchItem[] = messageSentEvents.map(
          (messageSentEvent) => ({
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          }),
        );
        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          channels: [channel],
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]).toEqual(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            variant: expect.objectContaining({
              type: channel,
            }),
          }),
        );
      });
    });

    describe("when filtering by template id", () => {
      let templateId: string;
      beforeEach(async () => {
        templateId = randomUUID();

        const messageSentEvents: (Omit<MessageSendSuccess, "type"> & {
          templateId: string;
        })[] = [
          {
            templateId,
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "test-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          },
          {
            templateId: "invalid-template-id",
            variant: {
              type: ChannelType.Webhook,
              to: "https://example.com/events",
              request: {},
              response: { status: 200 },
            },
          },
        ];
        const events: BatchItem[] = messageSentEvents.map(
          (messageSentEvent) => ({
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          }),
        );
        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          templateIds: [templateId],
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]).toEqual(
          expect.objectContaining({
            templateId,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            variant: expect.objectContaining({
              type: ChannelType.Email,
            }),
          }),
        );
      });
    });

    describe("when filtering by to", () => {
      let to1: string;
      let to2: string;

      beforeEach(async () => {
        to1 = `test-to-${randomUUID()}@email.com`;
        to2 = "https://example.com/events";

        const messageSentEvents: Omit<MessageSendSuccess, "type">[] = [
          {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: to1,
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          },
          {
            variant: {
              type: ChannelType.Webhook,
              to: to2,
              request: {},
              response: { status: 200 },
            },
          },
          {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "bad-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          },
        ];
        const events: BatchItem[] = messageSentEvents.map(
          (messageSentEvent, i) => ({
            userId: randomUUID(),
            timestamp: new Date(Date.now() - i * 1000).toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          }),
        );
        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        const deliveries = await searchDeliveries({
          workspaceId,
          to: [to1, to2],
          limit: 10,
        });
        expect(deliveries.items).toHaveLength(2);
        expect(deliveries.items[0]).toEqual(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            variant: expect.objectContaining({
              to: to1,
            }),
          }),
        );
        expect(deliveries.items[1]).toEqual(
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            variant: expect.objectContaining({
              to: to2,
            }),
          }),
        );
      });
    });

    describe("when paginating", () => {
      beforeEach(async () => {
        const events: BatchItem[] = times(15, () => {
          const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
            variant: {
              type: ChannelType.Email,
              from: "test-from@email.com",
              to: "test-to@email.com",
              body: "body",
              subject: "subject",
              provider: {
                type: EmailProviderType.SendGrid,
              },
            },
          };
          return {
            userId: randomUUID(),
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            properties: {
              workspaceId,
              journeyId: randomUUID(),
              nodeId: randomUUID(),
              runId: randomUUID(),
              templateId: randomUUID(),
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          };
        });
        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });
      });
      it("returns the correct number of items", async () => {
        let deliveries = await searchDeliveries({
          workspaceId,
          limit: 10,
        });
        if (!deliveries.cursor) {
          throw new Error("cursor is missing");
        }
        expect(deliveries.items).toHaveLength(10);
        deliveries = await searchDeliveries({
          workspaceId,
          limit: 10,
          cursor: deliveries.cursor,
        });
        expect(deliveries.items).toHaveLength(5);
        expect(deliveries.cursor).toBeUndefined();
      });
    });

    describe("when filtering by context values using batchMessageUsers", () => {
      let templateId: string;

      beforeEach(() => {
        templateId = randomUUID();
      });

      it("should filter deliveries by context values", async () => {
        const userId1 = randomUUID();
        const userId2 = randomUUID();
        const userId3 = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        // Create MessageSent events with different context values directly
        const events: BatchItem[] = [
          {
            userId: userId1,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            context: {
              source: "website",
              campaign: "spring-sale",
            },
            properties: {
              workspaceId,
              templateId,
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: userId2,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            context: {
              source: "mobile-app",
              region: "us-west",
            },
            properties: {
              workspaceId,
              templateId,
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
          {
            userId: userId3,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            context: {
              campaign: "summer-sale",
              region: "us-west",
            },
            properties: {
              workspaceId,
              templateId,
              messageId: randomUUID(),
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });

        // Test filtering by context values that exist
        const springCampaignResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "campaign",
              value: "spring-sale",
            },
          ],
        });

        expect(springCampaignResults.items).toHaveLength(1);
        // Should find the delivery for userId1 who has spring-sale campaign

        const websiteSourceResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "source",
              value: "website",
            },
          ],
        });

        expect(websiteSourceResults.items).toHaveLength(1);
        // Should find the delivery for userId1 who has website source

        const regionResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "region",
              value: "us-west",
            },
          ],
        });

        expect(regionResults.items).toHaveLength(2);
        // Should find deliveries for userId2 and userId3 who inherited the batch region

        // Test filtering by context values that don't exist
        const nonExistentResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "nonexistent",
              value: "value",
            },
          ],
        });

        expect(nonExistentResults.items).toHaveLength(0);

        // Test filtering by multiple context values (AND logic)
        const multipleContextResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "source",
              value: "mobile-app",
            },
            {
              key: "region",
              value: "us-west",
            },
          ],
        });

        expect(multipleContextResults.items).toHaveLength(1);
        // Should find the delivery for userId2 who has mobile-app source and inherited us-west region
      });

      it("should combine contextValues and triggeringProperties with OR logic", async () => {
        const userId1 = randomUUID();
        const triggeringMessageId = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: {
              type: EmailProviderType.SendGrid,
            },
          },
        };

        // Create a triggering event and a MessageSent event with context
        const events: BatchItem[] = [
          // Triggering event with properties that won't match
          {
            userId: userId1,
            timestamp: new Date(Date.now() - 1000).toISOString(),
            type: EventType.Track,
            messageId: triggeringMessageId,
            event: "some-triggering-event",
            properties: {
              workspaceId,
              differentProp: "different-value",
            },
          },
          // MessageSent event with context
          {
            userId: userId1,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: randomUUID(),
            event: InternalEventType.MessageSent,
            context: {
              source: "website",
            },
            properties: {
              workspaceId,
              templateId,
              messageId: randomUUID(),
              triggeringMessageId,
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: {
            batch: events,
          },
        });

        // Test that both contextValues and triggeringProperties work with OR logic
        const combinedResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "source",
              value: "website",
            },
          ],
          triggeringProperties: [
            {
              key: "nonexistent",
              value: "value",
            },
          ],
        });

        expect(combinedResults.items).toHaveLength(1);
        // Should find the delivery because contextValues match (OR logic)

        const noMatchResults = await searchDeliveries({
          workspaceId,
          contextValues: [
            {
              key: "nonexistent1",
              value: "value1",
            },
          ],
          triggeringProperties: [
            {
              key: "nonexistent2",
              value: "value2",
            },
          ],
        });

        expect(noMatchResults.items).toHaveLength(0);
        // Should find no deliveries because neither condition matches
      });

      it("matches numeric array when filter value is a string for contextValues (studentIds)", async () => {
        const userIdLocal = randomUUID();
        const messageIdLocal = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: { type: EmailProviderType.SendGrid },
          },
        };

        const events: BatchItem[] = [
          {
            userId: userIdLocal,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: messageIdLocal,
            event: InternalEventType.MessageSent,
            context: {
              studentIds: [741207],
            },
            properties: {
              workspaceId,
              templateId: randomUUID(),
              messageId: messageIdLocal,
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: { batch: events },
        });

        const deliveries = await searchDeliveries({
          workspaceId,
          contextValues: [{ key: "studentIds", value: "741207" }],
          limit: 10,
        });

        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.originMessageId).toEqual(messageIdLocal);
      });

      it("matches numeric scalar when filter value is a string for contextValues (studentId)", async () => {
        const userIdLocal = randomUUID();
        const messageIdLocal = randomUUID();

        const messageSentEvent: Omit<MessageSendSuccess, "type"> = {
          variant: {
            type: ChannelType.Email,
            from: "test-from@email.com",
            to: "test-to@email.com",
            body: "body",
            subject: "subject",
            provider: { type: EmailProviderType.SendGrid },
          },
        };

        const events: BatchItem[] = [
          {
            userId: userIdLocal,
            timestamp: new Date().toISOString(),
            type: EventType.Track,
            messageId: messageIdLocal,
            event: InternalEventType.MessageSent,
            context: {
              studentId: 741207,
            },
            properties: {
              workspaceId,
              templateId: randomUUID(),
              messageId: messageIdLocal,
              ...messageSentEvent,
            },
          },
        ];

        await submitBatch({
          workspaceId,
          data: { batch: events },
        });

        const deliveries = await searchDeliveries({
          workspaceId,
          contextValues: [{ key: "studentId", value: "741207" }],
          limit: 10,
        });

        // Expecting a semantic match, but current implementation likely fails
        expect(deliveries.items).toHaveLength(1);
        expect(deliveries.items[0]?.originMessageId).toEqual(messageIdLocal);
      });
    });
  });

  describe("searchDeliveriesCount", () => {
    it("returns the deduplicated count for matching deliveries", async () => {
      const messageSentEventProperties: Omit<MessageSendSuccess, "type"> = {
        variant: {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body",
          subject: "subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        },
      };

      const sharedTemplateId = randomUUID();
      const firstEvent: BatchItem = {
        userId: randomUUID(),
        timestamp: new Date().toISOString(),
        type: EventType.Track,
        messageId: randomUUID(),
        event: InternalEventType.MessageSent,
        properties: {
          workspaceId,
          journeyId: randomUUID(),
          nodeId: randomUUID(),
          runId: randomUUID(),
          templateId: sharedTemplateId,
          messageId: randomUUID(),
          ...messageSentEventProperties,
        },
      };
      const duplicateEvent = firstEvent;
      const secondEvent: BatchItem = {
        userId: randomUUID(),
        timestamp: new Date().toISOString(),
        type: EventType.Track,
        messageId: randomUUID(),
        event: InternalEventType.MessageSent,
        properties: {
          workspaceId,
          journeyId: randomUUID(),
          nodeId: randomUUID(),
          runId: randomUUID(),
          templateId: randomUUID(),
          messageId: randomUUID(),
          ...messageSentEventProperties,
        },
      };

      await submitBatch({
        workspaceId,
        data: {
          batch: [firstEvent, duplicateEvent, secondEvent],
        },
      });

      const count = await searchDeliveriesCount({
        workspaceId,
      });

      expect(count).toBe(2);

      const filteredCount = await searchDeliveriesCount({
        workspaceId,
        templateIds: [sharedTemplateId],
      });

      expect(filteredCount).toBe(1);
    });
  });
  describe("parseSearchDeliveryRow", () => {
    it("accepts either messageType or channel", () => {
      const row: SearchDeliveryRow = {
        sent_at: "2023-08-01 01:41:18.585",
        updated_at: "2023-08-01 01:41:18.585",
        last_clicked_at: null,
        click_count: 0,
        last_opened_at: null,
        open_count: 0,
        last_event: "DFInternalMessageSent",
        origin_message_id: "043ddf20-b4a6-4e88-a7b6-15c88b9617de",
        user_or_anonymous_id: "3dae7dd0-cc99-4a76-b298-af33dd606b27",
        workspace_id: "4f0732c7-e505-45f1-b052-4d08e30e7c33",
        is_anonymous: 0,
        properties: JSON.stringify({
          body: "body",
          emailProvider: "SendGrid",
          from: "test2@email.com",
          journeyId: "d2dd13d3-d905-4a83-b9c2-eeb9c1f4bea2",
          messageType: "Email",
          nodeId: "60b133f1-9957-4aa8-a8df-8a26b8e577db",
          runId: "2dffde47-0438-423e-bc36-7c6f1d635677",
          subject: "subject",
          templateId: "bd9dad3b-7cc5-427c-8838-6aa5cbc4dd0b",
          to: "test1@email.com",
        }),
      };
      const result = parseSearchDeliveryRow(row);
      expect(result).not.toBeNull();
      expect(result).toMatchObject({ lastClickedAt: null, clickCount: 0 });
    });

    it("respects the deprecated format for deliveries events", () => {
      const row: SearchDeliveryRow = {
        sent_at: "2023-08-01 01:41:18.585",
        updated_at: "2023-08-01 01:41:18.585",
        last_clicked_at: null,
        click_count: 0,
        last_opened_at: null,
        open_count: 0,
        last_event: "DFInternalMessageSent",
        origin_message_id: randomUUID(),
        user_or_anonymous_id: randomUUID(),
        workspace_id: randomUUID(),
        is_anonymous: 0,
        properties: JSON.stringify({
          email: "test@email.com",
          journeyId: randomUUID(),
          messageId: randomUUID(),
          nodeId: randomUUID(),
          runId: randomUUID(),
          templateId: randomUUID(),
          userId: randomUUID(),
          workspaceId: randomUUID(),
          lastClickedAt: "2099-01-01T00:00:00.000Z",
          clickCount: 99,
          originMessageId: randomUUID(),
        }),
      };
      const result = parseSearchDeliveryRow(row);
      expect(result).not.toBeNull();
      expect(result).toMatchObject({
        originMessageId: row.origin_message_id,
        userId: row.user_or_anonymous_id,
        lastClickedAt: null,
        clickCount: 0,
      });
    });
  });
  describe("getDeliveryBody", () => {
    let userId: string;

    beforeEach(() => {
      userId = randomUUID();
    });

    describe("when filtering by journeyId and templateId", () => {
      let journeyId: string;
      let templateId: string;
      let expectedVariant: MessageSendSuccessVariant;

      beforeEach(async () => {
        journeyId = randomUUID();
        templateId = randomUUID();
        expectedVariant = {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body",
          subject: "subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        };

        const correctEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId,
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId,
            messageId: randomUUID(),
            variant: expectedVariant,
          },
        };

        const wrongEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            messageId: randomUUID(),
            variant: {
              ...expectedVariant,
              body: "wrong body",
            },
          },
        };

        await submitBatch({
          workspaceId,
          data: {
            batch: [correctEvent, wrongEvent],
          },
        });
      });

      it("returns the correct body", async () => {
        const result = await getDeliveryBody({
          workspaceId,
          userId,
          journeyId,
          templateId,
        });

        expect(result).toEqual(expectedVariant);
      });
    });

    describe("when filtering by triggeringMessageId", () => {
      let triggeringMessageId: string;
      let expectedVariant: MessageSendSuccessVariant;

      beforeEach(async () => {
        triggeringMessageId = randomUUID();
        expectedVariant = {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body",
          subject: "subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        };

        const correctEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            messageId: randomUUID(),
            triggeringMessageId,
            variant: expectedVariant,
          },
        };

        const wrongEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            messageId: randomUUID(),
            triggeringMessageId: randomUUID(),
            variant: {
              ...expectedVariant,
              body: "wrong body",
            },
          },
        };

        await submitBatch({
          workspaceId,
          data: {
            batch: [correctEvent, wrongEvent],
          },
        });
      });

      it("returns the correct body", async () => {
        const result = await getDeliveryBody({
          workspaceId,
          userId,
          triggeringMessageId,
        });

        expect(result).toEqual(expectedVariant);
      });
    });

    describe("when filtering by messageId", () => {
      let messageId: string;
      let expectedVariant: MessageSendSuccessVariant;

      beforeEach(async () => {
        messageId = randomUUID();
        expectedVariant = {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "body",
          subject: "subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        };

        const correctEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId,
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            variant: expectedVariant,
          },
        };

        const wrongEvent: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            variant: {
              ...expectedVariant,
              body: "wrong body",
            },
          },
        };

        await submitBatch({
          workspaceId,
          data: {
            batch: [correctEvent, wrongEvent],
          },
        });
      });

      it("returns the correct body", async () => {
        const result = await getDeliveryBody({
          workspaceId,
          userId,
          messageId,
        });

        expect(result).toEqual(expectedVariant);
      });
    });

    describe("when filtering by both triggeringMessageId and messageId with OR condition", () => {
      let triggeringMessageId: string;
      let messageId: string;
      let expectedVariant1: MessageSendSuccessVariant;
      let expectedVariant2: MessageSendSuccessVariant;

      beforeEach(async () => {
        triggeringMessageId = randomUUID();
        messageId = randomUUID();
        expectedVariant1 = {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "triggering message body",
          subject: "triggering subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        };
        expectedVariant2 = {
          type: ChannelType.Email,
          from: "test-from@email.com",
          to: "test-to@email.com",
          body: "message id body",
          subject: "message id subject",
          provider: {
            type: EmailProviderType.SendGrid,
          },
        };

        const event1: BatchItem = {
          userId,
          timestamp: new Date(Date.now() - 1000).toISOString(),
          type: EventType.Track,
          messageId: randomUUID(),
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            triggeringMessageId,
            variant: expectedVariant1,
          },
        };

        const event2: BatchItem = {
          userId,
          timestamp: new Date().toISOString(),
          type: EventType.Track,
          messageId,
          event: InternalEventType.MessageSent,
          properties: {
            workspaceId,
            journeyId: randomUUID(),
            nodeId: randomUUID(),
            runId: randomUUID(),
            templateId: randomUUID(),
            variant: expectedVariant2,
          },
        };

        await submitBatch({
          workspaceId,
          data: {
            batch: [event1, event2],
          },
        });
      });

      it("returns the most recent delivery when both triggeringMessageId and messageId are provided", async () => {
        const result = await getDeliveryBody({
          workspaceId,
          userId,
          triggeringMessageId,
          messageId,
        });

        // Should return the most recent one (event2 with messageId)
        expect(result).toEqual(expectedVariant2);
      });
    });
  });

  describe("send identity across sent, delivered and opened", () => {
    const variant = {
      type: ChannelType.Email, from: "sender@example.com",
      to: "reader@example.com", subject: "Identity", body: "body",
      provider: { type: EmailProviderType.SendGrid },
    };
    let userId: string;
    let journeyId: string;
    let nodeId: string;
    let templateId: string;
    let logicalId: string;
    let startDate: string;
    let endDate: string;

    beforeEach(() => {
      userId = randomUUID();
      journeyId = randomUUID();
      nodeId = randomUUID();
      templateId = randomUUID();
      logicalId = randomUUID();
      const now = Date.now();
      startDate = new Date(now - 3_600_000).toISOString();
      endDate = new Date(now + 3_600_000).toISOString();
    });

    function outcomes(): BatchItem[] {
      const properties = { journeyId, nodeId, templateId, messageId: logicalId };
      return [
        { type: EventType.Track, event: InternalEventType.EmailDelivered, userId, messageId: randomUUID(), timestamp: new Date(Date.now() + 1000).toISOString(), properties },
        { type: EventType.Track, event: InternalEventType.EmailOpened, userId, messageId: randomUUID(), timestamp: new Date(Date.now() + 2000).toISOString(), properties },
      ];
    }

    async function expectOpenedSend(sentMessageId: string) {
      const search = await searchDeliveries({ workspaceId });
      expect(search.items).toHaveLength(1);
      expect(search.items[0]).toMatchObject({
        originMessageId: logicalId, status: InternalEventType.EmailOpened, openCount: 1,
      });
      expect(await searchDeliveriesCount({ workspaceId })).toBe(1);
      const opened = await searchDeliveries({ workspaceId, statuses: [InternalEventType.EmailOpened] });
      expect(opened.items).toHaveLength(1);
      const sentOnly = await searchDeliveries({ workspaceId, statuses: [InternalEventType.MessageSent] });
      expect(sentOnly.items).toHaveLength(0);
      const { summary } = await getSummarizedData({ workspaceId, startDate, endDate, filters: { channel: ChannelType.Email } });
      expect(summary).toEqual({ sent: 1, deliveries: 1, opens: 1, clicks: 0, bounces: 0 });
      const chart = await getChartData({ workspaceId, startDate, endDate, groupBy: "messageState" });
      const totals = new Map<string, number>();
      for (const point of chart.data) {
        totals.set(point.groupKey ?? "", (totals.get(point.groupKey ?? "") ?? 0) + Number(point.count));
      }
      expect(Object.fromEntries(totals)).toEqual({ sent: 1, delivered: 1, opened: 1 });
      const { nodeStats } = await getJourneyEditorStats({ workspaceId, journeyId, startDate, endDate });
      expect(nodeStats[nodeId]).toEqual({ sent: 1, delivered: 1, opened: 1, clicked: 0, bounced: 0 });
      await expect(getDeliveryBody({ workspaceId, userId, messageId: logicalId })).resolves.toEqual(variant);
      await expect(getDeliveryBody({ workspaceId, userId, messageId: sentMessageId })).resolves.toEqual(variant);
    }

    it("joins outcomes carrying the logical id to a newsletter accepted-send event", async () => {
      const sendId = randomUUID();
      const acceptedId = uuidv5(`newsletter-accepted:${sendId}`, workspaceId);
      await submitBatch({ workspaceId, data: { batch: [
        {
          type: EventType.Track, event: InternalEventType.MessageQueued, userId,
          messageId: logicalId, timestamp: new Date().toISOString(),
          properties: { journeyId, nodeId, templateId },
        },
        {
          type: EventType.Track, event: InternalEventType.MessageSent, userId,
          messageId: acceptedId, timestamp: new Date().toISOString(),
          properties: {
            workspaceId, journeyId, nodeId, templateId, userId,
            messageId: logicalId, channel: ChannelType.Email,
            variant, newsletterSendId: sendId,
          },
        },
        ...outcomes(),
      ] } });
      await expectOpenedSend(acceptedId);
    });

    it("keeps non-newsletter sent events on their own id", async () => {
      await submitBatch({ workspaceId, data: { batch: [
        {
          type: EventType.Track, event: InternalEventType.MessageSent, userId,
          messageId: logicalId, timestamp: new Date().toISOString(),
          properties: { workspaceId, journeyId, nodeId, templateId, variant },
        },
        ...outcomes(),
      ] } });
      await expectOpenedSend(logicalId);
    });
  });
});
