import {
  isCancellation,
  log,
  patched,
  proxyActivities,
} from "@temporalio/workflow";

import type * as activities from "./temporal/activities";

const { emitGlobalSignals } = proxyActivities<typeof activities>({
  startToCloseTimeout: "5 minutes",
});

const { drainTelnyxEmailEvents } = proxyActivities<typeof activities>({
  // One ingestion call can use the existing 180-second ClickHouse timeout.
  startToCloseTimeout: "5 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "5 seconds",
    maximumInterval: "30 seconds",
  },
});

const {
  drainNewsletterSends,
  drainNewsletterWebhookReceipts,
  drainPublicationAutomations,
  refreshTruckHealth,
  reconcileProviderWebhooks,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "5 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 3, initialInterval: "5 seconds", maximumInterval: "30 seconds" },
});

export const GLOBAL_CRON_ID = "global-cron-workflow";

export async function globalCronWorkflow() {
  // activity isolation
  const isolated = patched("global-cron-isolation-v1");
  async function run(name: string, step: () => Promise<unknown>) {
    if (!isolated) {
      await step();
      return;
    }
    try {
      await step();
    } catch (err) {
      if (isCancellation(err)) throw err;
      log.error("global cron activity failed", { activity: name });
    }
  }
  await run("emitGlobalSignals", () => emitGlobalSignals());
  if (patched("telnyx-email-events-v1")) {
    await run("drainTelnyxEmailEvents", () => drainTelnyxEmailEvents());
  }
  if (patched("ronin-publication-workers-v1")) {
    // Apply suppression receipts before admitting queued mail or coordinating subscribers.
    await run("drainNewsletterWebhookReceipts", () =>
      drainNewsletterWebhookReceipts(),
    );
    await run("drainPublicationAutomations", () =>
      drainPublicationAutomations(),
    );
    if (patched("fleet-health-refresh-v1")) {
      await run("refreshTruckHealth", () => refreshTruckHealth());
    }
    if (patched("provider-webhook-sync-v1")) {
      await run("reconcileProviderWebhooks", () =>
        reconcileProviderWebhooks(),
      );
    }
    await run("drainNewsletterSends", () => drainNewsletterSends());
  }
}
