/* eslint-disable @typescript-eslint/no-use-before-define */
/* eslint-disable @typescript-eslint/consistent-type-assertions */
import { Context, Emitter, Liquid, TagToken, TopLevelToken } from "liquidjs";

import { SubscriptionManagementTemplateContext } from "./types";

/**
 * CSS Class API for Subscription Management Pages
 *
 * These classes are used by the inline JavaScript to attach behavior:
 * - df-subscription-form: Main form container
 * - df-subscription-checkbox: Individual subscription checkboxes (data-subscription-id, data-channel)
 * - df-save-button: Save preferences button
 * - df-success-message: Success notification container
 * - df-error-message: Error notification container
 */

// Create the Liquid engine and register custom tags
const liquid = new Liquid();

/**
 * Custom Liquid tag that renders all hidden form fields needed for subscription management.
 * Usage: {% subscription_hidden_fields %}
 *
 * Renders:
 * - w (workspaceId)
 * - h (hash)
 * - i (identifier)
 * - ik (identifierKey)
 * - isPreview (if in preview mode)
 */
liquid.registerTag("subscription_hidden_fields", {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  parse(tagToken: TagToken, remainTokens: TopLevelToken[]) {
    // No arguments to parse
  },
  // eslint-disable-next-line require-yield
  *render(ctx: Context, emitter: Emitter) {
    const workspaceId = ctx.get(["workspaceId"]) as string;
    const hash = ctx.get(["hash"]) as string;
    const identifier = ctx.get(["identifier"]) as string;
    const identifierKey = ctx.get(["identifierKey"]) as string;
    const isPreview = ctx.get(["isPreview"]) as boolean;

    let html = `<input type="hidden" name="w" value="${escapeHtml(workspaceId)}">
    <input type="hidden" name="h" value="${escapeHtml(hash)}">
    <input type="hidden" name="i" value="${escapeHtml(identifier)}">
    <input type="hidden" name="ik" value="${escapeHtml(identifierKey)}">`;

    if (isPreview) {
      html += `\n    <input type="hidden" name="isPreview" value="true">`;
    }

    emitter.write(html);
  },
});

/**
 * Escapes HTML special characters to prevent XSS
 */
function escapeHtml(str: string): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export const DEFAULT_SUBSCRIPTION_TEMPLATE = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Subscription Preferences - {{ workspaceName | escape }}</title>
  <style>
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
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
      overflow: hidden;
    }
    .card-header {
      padding: 24px;
      border-bottom: 1px solid #e5e5e5;
    }
    .header-content {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }
    .success-icon {
      flex-shrink: 0;
      width: 40px;
      height: 40px;
      background-color: #dcfce7;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .success-icon svg {
      width: 20px;
      height: 20px;
      color: #16a34a;
    }
    .header-text h1 {
      font-size: 1.25rem;
      font-weight: 600;
      color: #0a0a0a;
      margin-bottom: 4px;
      line-height: 1.4;
    }
    .header-text p {
      font-size: 0.875rem;
      color: #737373;
    }
    .card-content {
      padding: 24px;
    }
    .section-label {
      font-size: 0.875rem;
      font-weight: 500;
      color: #737373;
      margin-bottom: 16px;
    }
    .channel-group {
      margin-bottom: 12px;
    }
    .channel-name {
      font-size: 1rem;
      font-weight: 500;
      color: #0a0a0a;
      padding: 4px 0;
    }
    .subscriptions {
      margin-left: 36px;
      border-left: 2px solid #e5e5e5;
      padding-left: 24px;
      margin-top: 8px;
    }
    .subscription-label {
      display: flex;
      align-items: center;
      gap: 12px;
      cursor: pointer;
      padding: 6px 0;
    }
    .subscription-label input[type="checkbox"] {
      width: 16px;
      height: 16px;
      cursor: pointer;
      accent-color: #0858D9;
    }
    .subscription-label span {
      font-size: 0.875rem;
      font-weight: 400;
      color: #737373;
    }
    .card-footer {
      padding: 16px 24px;
      border-top: 1px solid #e5e5e5;
      display: flex;
      justify-content: flex-end;
      gap: 12px;
    }
    .btn {
      padding: 10px 20px;
      font-size: 0.875rem;
      font-weight: 500;
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .btn-outline {
      background: white;
      border: 1px solid #e5e5e5;
      color: #0a0a0a;
    }
    .btn-outline:hover {
      background: #f5f5f5;
    }
    a.btn {
      display: inline-block;
      text-align: center;
      text-decoration: none;
    }
    .btn-primary {
      background: #0858D9;
      border: 1px solid #0858D9;
      color: white;
    }
    .btn-primary:hover {
      background: #0747b3;
      border-color: #0747b3;
    }
    .btn-primary:disabled {
      background: #7fadeb;
      border-color: #7fadeb;
      cursor: not-allowed;
    }
    .df-success-message {
      background-color: #dcfce7;
      border: 1px solid #bbf7d0;
      border-radius: 8px;
      padding: 12px 16px;
      margin-bottom: 16px;
      color: #166534;
      font-size: 0.875rem;
    }
    .df-error-message {
      background-color: #fee2e2;
      border: 1px solid #fecaca;
      border-radius: 8px;
      padding: 12px 16px;
      margin-bottom: 16px;
      color: #991b1b;
      font-size: 0.875rem;
    }
    .pending-change {
      border-bottom: 1px solid #e5e5e5;
    }
    .pending-change .btn {
      width: 100%;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="card-header">
      <div class="header-content">
        <div class="success-icon">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
            <polyline points="22 4 12 14.01 9 11.01"/>
          </svg>
        </div>
        <div class="header-text">
          <h1>
            {% if cancelled %}
              No changes made
            {% elsif subscriptionChange %}
              {% if subscriptionChange == "Subscribe" %}
                You have subscribed to {{ changedSubscriptionName | escape }}
              {% else %}
                You have unsubscribed from {{ changedSubscriptionName | escape }}
              {% endif %}
            {% elsif pendingSubscriptionChange %}
              {% if pendingSubscriptionChange == "Subscribe" %}
                Subscribe to {{ changedSubscriptionName | escape }}
              {% else %}
                Unsubscribe from {{ changedSubscriptionName | escape }}
              {% endif %}
            {% else %}
              Manage your preferences for {{ workspaceName | escape }}
            {% endif %}
          </h1>
          <p>
            {% if cancelled %}
              {% if cancelledSubscribed %}You're still subscribed{% else %}You're not subscribed{% endif %}{% if changedSubscriptionName %} to {{ changedSubscriptionName | escape }}{% endif %}. You can close this page.
            {% else %}
              Manage your communication preferences below
            {% endif %}
          </p>
        </div>
      </div>
    </div>

    {% unless cancelled %}
    {% if pendingSubscriptionChange %}
    <form class="df-subscription-change-form" method="POST">
      {% subscription_hidden_fields %}
      <input type="hidden" name="s" value="{{ pendingSubscriptionId | escape }}">
      <input type="hidden" name="sub" value="{% if pendingSubscriptionChange == "Subscribe" %}1{% else %}0{% endif %}">
      <div class="card-content pending-change">
        {% if error %}
        <div class="df-error-message">
          Failed to save preferences. Please try again.
        </div>
        {% endif %}
        <button type="submit" class="btn btn-primary df-change-button">
          {% if pendingSubscriptionChange == "Subscribe" %}Subscribe to {{ changedSubscriptionName | escape }}{% else %}Unsubscribe from {{ changedSubscriptionName | escape }}{% endif %}
        </button>
      </div>
    </form>
    {% endif %}

    <form class="df-subscription-form" method="POST">
      {% subscription_hidden_fields %}

      <div class="card-content">
        {% if success %}
        {% unless subscriptionChange %}
        <div class="df-success-message">
          Preferences saved successfully!
        </div>
        {% endunless %}
        {% endif %}

        {% if previewSubmitted %}
        <div class="df-success-message">
          Preview: Subscription preferences would be updated.
        </div>
        {% endif %}

        {% if error %}
        {% unless pendingSubscriptionChange %}
        <div class="df-error-message">
          Failed to save preferences. Please try again.
        </div>
        {% endunless %}
        {% endif %}

        <div class="section-label">Communication Channels</div>

        {% for channel in channels %}
        <div class="channel-group">
          <h2 class="channel-name">{{ channel.name | escape }}</h2>

          <div class="subscriptions">
            {% for subscription in channel.subscriptions %}
            <label class="subscription-label">
              <input type="checkbox"
                     class="df-subscription-checkbox"
                     name="sub_{{ subscription.id | escape }}"
                     value="true"
                     data-subscription-id="{{ subscription.id | escape }}"
                     data-channel="{{ channel.name | escape }}"
                     {% if subscription.isSubscribed %}checked{% endif %} />
              <span>{{ subscription.name | escape }}</span>
            </label>
            {% endfor %}
          </div>
        </div>
        {% endfor %}
      </div>

      <div class="card-footer">
        <a class="btn btn-outline df-cancel-link" href="{{ cancelUrl | escape }}">Cancel</a>
        <button type="submit" class="btn btn-primary df-save-button">Save Preferences</button>
      </div>
    </form>
    {% endunless %}
  </div>
</body>
</html>`;

/**
 * Renders a subscription management page using a Liquid template.
 *
 * @param context - The data to render into the template
 * @param template - Optional custom Liquid template. Uses default if not provided.
 * @returns The rendered HTML string
 */
export function renderSubscriptionManagementPage(
  context: SubscriptionManagementTemplateContext,
  template: string = DEFAULT_SUBSCRIPTION_TEMPLATE,
): string {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  const renderedTemplate: string = liquid.parseAndRenderSync(template, context);
  return renderedTemplate;
}
