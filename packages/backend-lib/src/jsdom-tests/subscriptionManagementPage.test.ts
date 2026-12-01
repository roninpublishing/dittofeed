/**
 * @jest-environment jsdom
 */

import {
  DEFAULT_SUBSCRIPTION_TEMPLATE,
  renderSubscriptionManagementPage,
} from "../subscriptionManagementTemplate";
import { SubscriptionManagementTemplateContext } from "../types";

// Helper to load jsdom dynamically
async function createJSDOM(
  html: string,
  options?: { runScripts?: "dangerously" },
) {
  const { JSDOM } = await import("jsdom");
  return new JSDOM(html, options);
}

// Helper to parse HTML and return a document
async function parseHTML(html: string): Promise<Document> {
  const dom = await createJSDOM(html);
  return dom.window.document;
}

describe("subscriptionManagementPage", () => {
  const createTestContext = (
    overrides: Partial<SubscriptionManagementTemplateContext> = {},
  ): SubscriptionManagementTemplateContext => ({
    workspaceName: "Test Workspace",
    workspaceId: "workspace-123",
    channels: [
      {
        name: "Email",
        subscriptions: [
          { id: "sub-1", name: "Newsletter", isSubscribed: true },
          { id: "sub-2", name: "Marketing", isSubscribed: false },
        ],
      },
      {
        name: "Mobile Push",
        subscriptions: [{ id: "sub-3", name: "Alerts", isSubscribed: true }],
      },
    ],
    hash: "test-hash",
    identifier: "test@example.com",
    identifierKey: "email",
    isPreview: false,
    ...overrides,
  });

  describe("DEFAULT_SUBSCRIPTION_TEMPLATE", () => {
    it("should contain all required CSS classes", () => {
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain("df-subscription-form");
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain(
        "df-subscription-checkbox",
      );
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).not.toContain("df-channel-toggle");
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain("df-save-button");
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain("df-success-message");
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain("df-error-message");
    });

    it("should contain liquid template variables", () => {
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain(
        "{% for channel in channels %}",
      );
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain(
        "{% for subscription in channel.subscriptions %}",
      );
    });

    it("should use form submission with POST method", () => {
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain('method="POST"');
      expect(DEFAULT_SUBSCRIPTION_TEMPLATE).toContain(
        "{% subscription_hidden_fields %}",
      );
    });
  });

  describe("renderSubscriptionManagementPage", () => {
    it("should render the template with context data", () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      expect(html).toContain("Test Workspace");
      expect(html).toContain("Newsletter");
      expect(html).toContain("Marketing");
      expect(html).toContain("Alerts");
    });

    it("should render hidden form fields", async () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);

      // Check for hidden inputs
      const workspaceInput = doc.querySelector(
        'input[name="w"]',
      ) as HTMLInputElement;
      const hashInput = doc.querySelector(
        'input[name="h"]',
      ) as HTMLInputElement;
      const identifierInput = doc.querySelector(
        'input[name="i"]',
      ) as HTMLInputElement;
      const identifierKeyInput = doc.querySelector(
        'input[name="ik"]',
      ) as HTMLInputElement;

      expect(workspaceInput).not.toBeNull();
      expect(workspaceInput.value).toBe("workspace-123");
      expect(hashInput).not.toBeNull();
      expect(hashInput.value).toBe("test-hash");
      expect(identifierInput).not.toBeNull();
      expect(identifierInput.value).toBe("test@example.com");
      expect(identifierKeyInput).not.toBeNull();
      expect(identifierKeyInput.value).toBe("email");
    });

    it("should not inject any script", () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      expect(html).not.toContain("<script");
      expect(html).not.toContain("onclick");
    });

    it("should render subscription change message when provided", () => {
      const context = createTestContext({
        subscriptionChange: "Subscribe",
        changedSubscriptionName: "Newsletter",
      });
      const html = renderSubscriptionManagementPage(context);

      expect(html).toContain("You have subscribed to Newsletter");
    });

    it("should render unsubscribe message with the subscription name when provided", () => {
      const context = createTestContext({
        subscriptionChange: "Unsubscribe",
        changedSubscriptionName: "Newsletter",
        changedSubscriptionChannel: "Email",
      });
      const html = renderSubscriptionManagementPage(context);

      expect(html).toContain("You have unsubscribed from Newsletter");
    });

    it("should render checkboxes with correct checked state", async () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);

      const sub1Checkbox = doc.querySelector(
        'input[data-subscription-id="sub-1"]',
      ) as HTMLInputElement;
      const sub2Checkbox = doc.querySelector(
        'input[data-subscription-id="sub-2"]',
      ) as HTMLInputElement;
      const sub3Checkbox = doc.querySelector(
        'input[data-subscription-id="sub-3"]',
      ) as HTMLInputElement;

      expect(sub1Checkbox).not.toBeNull();
      expect(sub2Checkbox).not.toBeNull();
      expect(sub3Checkbox).not.toBeNull();
      // Check the attribute presence
      expect(sub1Checkbox.hasAttribute("checked")).toBe(true);
      expect(sub2Checkbox.hasAttribute("checked")).toBe(false);
      expect(sub3Checkbox.hasAttribute("checked")).toBe(true);
    });

    it("should render a plain heading per channel without a master toggle", async () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);

      expect(doc.querySelector(".df-channel-toggle")).toBeNull();
      const headings = Array.from(
        doc.querySelectorAll(".channel-group h2"),
      ).map((heading) => heading.textContent);
      expect(headings).toEqual(["Email", "Mobile Push"]);
      expect(doc.querySelectorAll(".channel-group h2 input")).toHaveLength(0);
      expect(doc.querySelectorAll(".df-subscription-checkbox")).toHaveLength(3);
    });

    it("should have form element with POST method", async () => {
      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context);

      const document = await parseHTML(html);

      const form = document.querySelector(
        ".df-subscription-form",
      ) as HTMLFormElement;
      expect(form).not.toBeNull();
      expect(form.method.toLowerCase()).toBe("post");

      const saveButton = document.querySelector(".df-save-button");
      expect(saveButton).not.toBeNull();
    });
  });

  describe("cancel", () => {
    const cancelUrl = "?w=workspace-123&i=test%40example.com&cancelled=true";

    it("should render a plain Cancel link on the preference view", async () => {
      const html = renderSubscriptionManagementPage(
        createTestContext({ cancelUrl }),
      );
      const doc = await parseHTML(html);
      const link = doc.querySelector(".df-subscription-form a.df-cancel-link");
      expect(link).not.toBeNull();
      expect(link?.textContent).toBe("Cancel");
      expect(link?.getAttribute("href")).toBe(cancelUrl);
      expect(link?.hasAttribute("onclick")).toBe(false);
    });

    it("should render the Cancel link on the pending unsubscribe view", async () => {
      const html = renderSubscriptionManagementPage(
        createTestContext({
          cancelUrl,
          pendingSubscriptionChange: "Unsubscribe",
          pendingSubscriptionId: "sub-1",
          changedSubscriptionName: "Newsletter",
        }),
      );
      const doc = await parseHTML(html);
      expect(doc.querySelector(".df-subscription-change-form")).not.toBeNull();
      expect(doc.querySelector("a.df-cancel-link")).not.toBeNull();
    });

    it("should render the confirmation state without forms while subscribed", async () => {
      const html = renderSubscriptionManagementPage(
        createTestContext({
          cancelUrl,
          cancelled: true,
          cancelledSubscribed: true,
          changedSubscriptionName: "Newsletter",
        }),
      );
      const doc = await parseHTML(html);
      expect(doc.querySelector("h1")?.textContent?.trim()).toBe(
        "No changes made",
      );
      expect(doc.querySelector("p")?.textContent).toContain(
        "You're still subscribed to Newsletter. You can close this page.",
      );
      expect(doc.querySelector("form")).toBeNull();
      expect(doc.querySelector("a.df-cancel-link")).toBeNull();
    });

    it("should adapt the confirmation when already unsubscribed", async () => {
      const html = renderSubscriptionManagementPage(
        createTestContext({
          cancelled: true,
          cancelledSubscribed: false,
          changedSubscriptionName: "Newsletter",
        }),
      );
      const doc = await parseHTML(html);
      expect(doc.querySelector("p")?.textContent).toContain(
        "You're not subscribed to Newsletter. You can close this page.",
      );
      expect(html).not.toContain("still subscribed");
    });
  });

  describe("success/error/preview messages", () => {
    it("should show success message when success=true", async () => {
      const context = createTestContext({ success: true });
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);
      const successMessage = doc.querySelector(".df-success-message");
      expect(successMessage).not.toBeNull();
      expect(successMessage?.textContent).toContain(
        "Preferences saved successfully",
      );
    });

    it("should show error message when error=true", async () => {
      const context = createTestContext({ error: true });
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);
      const errorMessage = doc.querySelector(".df-error-message");
      expect(errorMessage).not.toBeNull();
      expect(errorMessage?.textContent).toContain("Failed to save");
    });

    it("should show preview submitted message when previewSubmitted=true", async () => {
      const context = createTestContext({ previewSubmitted: true });
      const html = renderSubscriptionManagementPage(context);

      expect(html).toContain("Preview: Subscription preferences would be");
    });

    it("should include isPreview hidden field when in preview mode", async () => {
      const context = createTestContext({ isPreview: true });
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);
      const isPreviewInput = doc.querySelector(
        'input[name="isPreview"]',
      ) as HTMLInputElement;
      expect(isPreviewInput).not.toBeNull();
      expect(isPreviewInput.value).toBe("true");
    });

    it("should escape data values in the default template", async () => {
      const payload = "<script>alert(1)</script>";
      const context = createTestContext({
        workspaceName: payload,
        subscriptionChange: "Subscribe",
        changedSubscriptionName: payload,
        channels: [
          {
            name: `"><img src=x onerror=alert(2)>`,
            subscriptions: [
              { id: `"><b>`, name: payload, isSubscribed: true },
            ],
          },
        ],
      });
      const html = renderSubscriptionManagementPage(context);

      expect(html).not.toContain(payload);
      expect(html).not.toContain("<img");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

      const doc = await parseHTML(html);
      expect(doc.querySelectorAll("script")).toHaveLength(0);
      expect(doc.querySelector("h1")?.textContent).toContain(payload);
      expect(doc.querySelector("img")).toBeNull();
      const checkbox = doc.querySelector(
        ".df-subscription-checkbox",
      ) as HTMLInputElement;
      expect(checkbox.getAttribute("name")).toBe(`sub_"><b>`);
      expect(checkbox.getAttribute("data-channel")).toBe(
        `"><img src=x onerror=alert(2)>`,
      );
    });
  });

  describe("pending subscription change", () => {
    it("should render an explicit unsubscribe button without a result message", async () => {
      const context = createTestContext({
        pendingSubscriptionChange: "Unsubscribe",
        pendingSubscriptionId: "sub-1",
        changedSubscriptionName: "Newsletter",
        changedSubscriptionChannel: "Email",
      });
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);
      const form = doc.querySelector(".df-subscription-change-form");
      expect(form).not.toBeNull();
      expect(
        (form?.querySelector('input[name="s"]') as HTMLInputElement).value,
      ).toBe("sub-1");
      expect(
        (form?.querySelector('input[name="sub"]') as HTMLInputElement).value,
      ).toBe("0");
      expect(form?.querySelector('input[name="w"]')).not.toBeNull();
      expect(form?.querySelector("button")?.textContent).toContain(
        "Unsubscribe from Newsletter",
      );
      expect(html).not.toContain("You have unsubscribed");
    });

    it("should not render the button once the change is complete", async () => {
      const context = createTestContext({
        subscriptionChange: "Unsubscribe",
        changedSubscriptionName: "Newsletter",
        changedSubscriptionChannel: "Email",
        success: true,
      });
      const html = renderSubscriptionManagementPage(context);

      const doc = await parseHTML(html);
      expect(doc.querySelector(".df-subscription-change-form")).toBeNull();
      expect(html).toContain("You have unsubscribed from Newsletter");
      expect(doc.querySelectorAll(".df-success-message")).toHaveLength(0);
    });
  });

  describe("custom templates", () => {
    it("should allow custom templates with form submission", () => {
      const customTemplate = `
        <html>
        <body>
          <h1>Custom: {{ workspaceName }}</h1>
          <form class="df-subscription-form" method="POST">
            {% subscription_hidden_fields %}
            {% for channel in channels %}
              <div>{{ channel.name }}</div>
            {% endfor %}
            <button class="df-save-button">Save</button>
          </form>
        </body>
        </html>
      `;

      const context = createTestContext();
      const html = renderSubscriptionManagementPage(context, customTemplate);

      expect(html).toContain("Custom: Test Workspace");
      expect(html).toContain("Email");
      expect(html).toContain("Mobile Push");
      // Should render hidden form fields
      expect(html).toContain('name="w"');
      expect(html).toContain('value="workspace-123"');
    });
  });
});
