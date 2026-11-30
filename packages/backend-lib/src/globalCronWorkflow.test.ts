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
});
