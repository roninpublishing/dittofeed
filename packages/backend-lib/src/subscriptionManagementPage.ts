import { eq } from "drizzle-orm";

import { db } from "./db";
import * as schema from "./db/schema";
import {
  DEFAULT_SUBSCRIPTION_TEMPLATE,
  renderSubscriptionManagementPage,
} from "./subscriptionManagementTemplate";
import {
  SubscriptionManagementChannel,
  SubscriptionManagementTemplateContext,
} from "./types";

export interface GenerateSubscriptionPageParams {
  workspaceId: string;
  workspaceName: string;
  subscriptions: {
    id: string;
    name: string;
    isSubscribed: boolean;
    channel: string;
  }[];
  hash: string;
  identifier: string;
  identifierKey: string;
  isPreview: boolean;
  subscriptionChange?: "Subscribe" | "Unsubscribe";
  pendingSubscriptionChange?: "Subscribe" | "Unsubscribe";
  changedSubscriptionId?: string;
  changedSubscriptionChannel?: string;
  /** Form submission result - preferences saved successfully */
  success?: boolean;
  /** Form submission result - error occurred */
  error?: boolean;
  /** Form submission in preview mode - would have saved */
  previewSubmitted?: boolean;
  cancelled?: boolean;
}

/**
 * Generate the subscription management page HTML.
 * Uses a custom template if one exists for the workspace,
 * otherwise uses the default template.
 */
export async function generateSubscriptionManagementPage(
  params: GenerateSubscriptionPageParams,
): Promise<string> {
  const {
    pendingSubscriptionChange,
    workspaceId,
    workspaceName,
    subscriptions,
    hash,
    identifier,
    identifierKey,
    isPreview,
    subscriptionChange,
    changedSubscriptionId,
    changedSubscriptionChannel,
    success,
    error,
    previewSubmitted,
    cancelled,
  } = params;

  // Get custom template if one exists
  const customTemplate =
    await db().query.subscriptionManagementTemplate.findFirst({
      where: eq(schema.subscriptionManagementTemplate.workspaceId, workspaceId),
    });

  // Group subscriptions by channel
  const channelMap = new Map<string, SubscriptionManagementChannel>();
  for (const sub of subscriptions) {
    let channel = channelMap.get(sub.channel);
    if (!channel) {
      channel = {
        name: sub.channel,
        subscriptions: [],
      };
      channelMap.set(sub.channel, channel);
    }
    channel.subscriptions.push({
      id: sub.id,
      name: sub.name,
      isSubscribed: sub.isSubscribed,
    });
  }

  const channels = Array.from(channelMap.values());

  // Find the changed subscription name if we have a changedSubscriptionId
  const changedSub = changedSubscriptionId
    ? subscriptions.find((s) => s.id === changedSubscriptionId)
    : undefined;
  const changedSubscriptionName = changedSub?.name;

  // Cancel link and state
  const cancelParams = new URLSearchParams({
    w: workspaceId,
    i: identifier,
    ik: identifierKey,
    h: hash,
  });
  if (changedSubscriptionId) {
    cancelParams.set("s", changedSubscriptionId);
  }
  cancelParams.set("cancelled", "true");
  if (isPreview) {
    cancelParams.set("isPreview", "true");
  }
  let cancelledSubscribed: boolean | undefined;
  if (cancelled) {
    cancelledSubscribed = changedSub
      ? changedSub.isSubscribed
      : subscriptions.some((s) => s.isSubscribed);
  }

  const context: SubscriptionManagementTemplateContext = {
    workspaceName,
    workspaceId,
    channels,
    hash,
    identifier,
    identifierKey,
    isPreview,
    subscriptionChange,
    pendingSubscriptionChange,
    pendingSubscriptionId: pendingSubscriptionChange
      ? changedSubscriptionId
      : undefined,
    changedSubscriptionName,
    changedSubscriptionChannel,
    success,
    error,
    previewSubmitted,
    cancelled,
    cancelledSubscribed,
    cancelUrl: `?${cancelParams.toString()}`,
  };

  const template = customTemplate?.template ?? DEFAULT_SUBSCRIPTION_TEMPLATE;

  return renderSubscriptionManagementPage(context, template);
}

export function renderStaticNoticePage(heading: string, message: string) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
      background-color: #fafafa;
      min-height: 100vh;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 16px;
    }
    .card {
      background: white;
      border-radius: 12px;
      box-shadow: 0 4px 24px rgba(0, 0, 0, 0.08);
      max-width: 640px;
      width: 100%;
      padding: 24px;
    }
    h1 { font-size: 1.25rem; font-weight: 600; color: #0a0a0a; margin-bottom: 4px; }
    p { font-size: 0.875rem; color: #737373; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
}
