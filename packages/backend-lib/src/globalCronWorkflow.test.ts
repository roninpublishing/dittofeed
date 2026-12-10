/**
 * @group temporal
 */
import { randomUUID } from "node:crypto";

import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";

import { createWorker } from "../test/temporal";
import { globalCronWorkflow } from "./globalCronWorkflow";

jest.setTimeout(60000);

describe("globalCronWorkflow", () => {
  let testEnv: TestWorkflowEnvironment;
  let worker: Worker;
  let workerRunPromise: Promise<void>;

  beforeAll(async () => {
    testEnv = await TestWorkflowEnvironment.createTimeSkipping();
  });

  afterAll(async () => {
    await testEnv.teardown();
  });

  afterEach(async () => {
    worker.shutdown();
    await workerRunPromise;
  });

  it("runs later drains after an earlier drain exhausts its retries", async () => {
    const receipts = jest.fn().mockRejectedValue(new Error("poison receipt"));
    const automations = jest.fn().mockResolvedValue(undefined);
    const sends = jest.fn().mockResolvedValue(undefined);
    worker = await createWorker({
      testEnv,
      buildId: randomUUID(),
      activityOverrides: {
        emitGlobalSignals: jest.fn().mockResolvedValue(undefined),
        drainTelnyxEmailEvents: jest.fn().mockResolvedValue(undefined),
        drainNewsletterWebhookReceipts: receipts,
        drainPublicationAutomations: automations,
        refreshTruckHealth: jest.fn().mockResolvedValue(undefined),
        reconcileProviderWebhooks: jest.fn().mockResolvedValue(undefined),
        drainNewsletterSends: sends,
      },
    });
    workerRunPromise = worker.run();
    await testEnv.client.workflow.execute(globalCronWorkflow, {
      workflowId: `global-cron-${randomUUID()}`,
      taskQueue: "default",
    });
    expect(receipts).toHaveBeenCalledTimes(3);
    expect(automations).toHaveBeenCalledTimes(1);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("still drains sends after the health refresh exhausts its retries", async () => {
    const health = jest.fn().mockRejectedValue(new Error("provider down"));
    const others = {
      emitGlobalSignals: jest.fn().mockResolvedValue(undefined),
      drainTelnyxEmailEvents: jest.fn().mockResolvedValue(undefined),
      drainNewsletterWebhookReceipts: jest.fn().mockResolvedValue(undefined),
      drainPublicationAutomations: jest.fn().mockResolvedValue(undefined),
      drainNewsletterSends: jest.fn().mockResolvedValue(undefined),
      reconcileProviderWebhooks: jest.fn().mockResolvedValue(undefined),
    };
    worker = await createWorker({
      testEnv,
      buildId: randomUUID(),
      activityOverrides: { ...others, refreshTruckHealth: health },
    });
    workerRunPromise = worker.run();
    await testEnv.client.workflow.execute(globalCronWorkflow, {
      workflowId: `global-cron-${randomUUID()}`,
      taskQueue: "default",
    });
    expect(health).toHaveBeenCalledTimes(3);
    for (const step of Object.values(others))
      expect(step).toHaveBeenCalledTimes(1);
  });

  it("runs the health refresh before admitting queued mail", async () => {
    const order: string[] = [];
    worker = await createWorker({
      testEnv,
      buildId: randomUUID(),
      activityOverrides: {
        emitGlobalSignals: jest.fn().mockResolvedValue(undefined),
        drainTelnyxEmailEvents: jest.fn().mockResolvedValue(undefined),
        drainNewsletterWebhookReceipts: jest.fn().mockResolvedValue(undefined),
        drainPublicationAutomations: jest.fn().mockResolvedValue(undefined),
        refreshTruckHealth: jest.fn(() => {
          order.push("health");
          return Promise.resolve();
        }),
        reconcileProviderWebhooks: jest.fn().mockResolvedValue(undefined),
        drainNewsletterSends: jest.fn(() => {
          order.push("sends");
          return Promise.resolve();
        }),
      },
    });
    workerRunPromise = worker.run();
    await testEnv.client.workflow.execute(globalCronWorkflow, {
      workflowId: `global-cron-${randomUUID()}`,
      taskQueue: "default",
    });
    expect(order).toEqual(["health", "sends"]);
  });

  it("still drains sends after the webhook sync exhausts its retries", async () => {
    const sync = jest.fn().mockRejectedValue(new Error("provider down"));
    const others = {
      emitGlobalSignals: jest.fn().mockResolvedValue(undefined),
      drainTelnyxEmailEvents: jest.fn().mockResolvedValue(undefined),
      drainNewsletterWebhookReceipts: jest.fn().mockResolvedValue(undefined),
      drainPublicationAutomations: jest.fn().mockResolvedValue(undefined),
      refreshTruckHealth: jest.fn().mockResolvedValue(undefined),
      drainNewsletterSends: jest.fn().mockResolvedValue(undefined),
    };
    worker = await createWorker({
      testEnv,
      buildId: randomUUID(),
      activityOverrides: { ...others, reconcileProviderWebhooks: sync },
    });
    workerRunPromise = worker.run();
    await testEnv.client.workflow.execute(globalCronWorkflow, {
      workflowId: `global-cron-${randomUUID()}`,
      taskQueue: "default",
    });
    expect(sync).toHaveBeenCalledTimes(3);
    for (const step of Object.values(others))
      expect(step).toHaveBeenCalledTimes(1);
  });

  it("syncs provider webhooks after the health refresh and before admitting queued mail", async () => {
    const order: string[] = [];
    const record = (name: string) =>
      jest.fn(() => {
        order.push(name);
        return Promise.resolve();
      });
    worker = await createWorker({
      testEnv,
      buildId: randomUUID(),
      activityOverrides: {
        emitGlobalSignals: jest.fn().mockResolvedValue(undefined),
        drainTelnyxEmailEvents: jest.fn().mockResolvedValue(undefined),
        drainNewsletterWebhookReceipts: jest.fn().mockResolvedValue(undefined),
        drainPublicationAutomations: jest.fn().mockResolvedValue(undefined),
        refreshTruckHealth: record("health"),
        reconcileProviderWebhooks: record("webhooks"),
        drainNewsletterSends: record("sends"),
      },
    });
    workerRunPromise = worker.run();
    await testEnv.client.workflow.execute(globalCronWorkflow, {
      workflowId: `global-cron-${randomUUID()}`,
      taskQueue: "default",
    });
    expect(order).toEqual(["health", "webhooks", "sends"]);
  });
});
