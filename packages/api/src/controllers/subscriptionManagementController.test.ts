import secureSession from "@fastify/secure-session";
import { submitBatch } from "backend-lib/src/apps/batch";
import { computePropertiesIncremental } from "backend-lib/src/computedProperties/computePropertiesWorkflow/activities";
import * as requestContextModule from "backend-lib/src/requestContext";
import {
  generateSubscriptionChangeUrl,
  getSubscriptionGroupDetails,
  getSubscriptionGroupWithAssignment,
  upsertSubscriptionGroup,
  upsertSubscriptionSecret,
} from "backend-lib/src/subscriptionGroups";
import {
  ChannelType,
  EventType,
  RequestContextErrorType,
  SavedUserPropertyResource,
  SubscriptionChange,
  SubscriptionGroup,
  SubscriptionGroupType,
  UserPropertyDefinitionType,
  Workspace,
} from "backend-lib/src/types";
import { upsertUserProperty } from "backend-lib/src/userProperties";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import fastify, { FastifyInstance } from "fastify";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";
import { err, ok } from "neverthrow";

import multipart from "../buildApp/multipart";
import subscriptionManagementController from "./subscriptionManagementController";

const ONE_CLICK_BODY = "List-Unsubscribe=One-Click";
const FORM = "application/x-www-form-urlencoded";
const BOUNDARY = "df-one-click";
const MULTIPART = `multipart/form-data; boundary=${BOUNDARY}`;

function multipartBody(parts: string[]) {
  return `${parts.map((part) => `--${BOUNDARY}\r\n${part}\r\n`).join("")}--${BOUNDARY}--\r\n`;
}
const ONE_CLICK_PART =
  'Content-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click';

describe("subscriptionManagementController POST /page", () => {
  let app: FastifyInstance;
  let workspace: Workspace;
  let subscriptionGroup: SubscriptionGroup;
  let userId: string;
  let subscriptionSecret: string;

  beforeEach(async () => {
    userId = randomUUID();
    workspace = unwrap(
      await createWorkspace({
        id: randomUUID(),
        name: `test-${randomUUID()}`,
        updatedAt: new Date(),
      }),
    );
    const emailUserProperty: SavedUserPropertyResource = unwrap(
      await upsertUserProperty({
        workspaceId: workspace.id,
        name: "email",
        definition: {
          type: UserPropertyDefinitionType.Trait,
          path: "email",
        },
      }),
    );
    subscriptionGroup = unwrap(
      await upsertSubscriptionGroup({
        workspaceId: workspace.id,
        id: randomUUID(),
        name: "test-group",
        type: SubscriptionGroupType.OptOut,
        channel: ChannelType.Email,
      }),
    );
    const secret = await upsertSubscriptionSecret({
      workspaceId: workspace.id,
    });
    if (!secret.value) {
      throw new Error("Subscription secret missing");
    }
    subscriptionSecret = secret.value;
    await submitBatch({
      workspaceId: workspace.id,
      data: {
        batch: [
          {
            type: EventType.Identify,
            userId,
            messageId: randomUUID(),
            traits: { email: "max@example.com" },
          },
        ],
      },
    });
    await computePropertiesIncremental({
      workspaceId: workspace.id,
      segments: [],
      userProperties: [emailUserProperty],
      journeys: [],
      integrations: [],
      now: Date.now(),
    });
    app = fastify();
    await app.register(secureSession, {
      key: Buffer.alloc(32, 7),
      cookie: { path: "/" },
    });
    TYPE_REFS.forEach((schema) => app.addSchema(schema));
    await app.register(multipart);
    await app.register(subscriptionManagementController);
    await app.ready();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  function unsubscribeUrl(overrides: { s?: string } = {}) {
    const url = new URL(
      generateSubscriptionChangeUrl({
        workspaceId: workspace.id,
        userId,
        subscriptionSecret,
        identifier: "max@example.com",
        identifierKey: "email",
        changedSubscription: subscriptionGroup.id,
        subscriptionChange: SubscriptionChange.Unsubscribe,
      }),
    );
    if (overrides.s) {
      url.searchParams.set("s", overrides.s);
    }
    return `/page${url.search}`;
  }

  async function currentAction() {
    const assignment = await getSubscriptionGroupWithAssignment({
      workspaceId: workspace.id,
      userId,
      subscriptionGroupId: subscriptionGroup.id,
    });
    if (!assignment) {
      throw new Error("Subscription group assignment missing");
    }
    return getSubscriptionGroupDetails(assignment).action;
  }

  describe("one-click unsubscribe", () => {
    it("opts the recipient out of the advertised group and repeats idempotently", async () => {
      expect(await currentAction()).toBeNull();
      const post = () =>
        app.inject({
          method: "POST",
          url: unsubscribeUrl(),
          headers: { "content-type": FORM },
          payload: ONE_CLICK_BODY,
        });
      const first = await post();
      expect(first.statusCode).toBe(204);
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
      const second = await post();
      expect(second.statusCode).toBe(204);
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
    });

    it("rejects a tampered signature without changing consent", async () => {
      const url = new URL(`http://localhost${unsubscribeUrl()}`);
      url.searchParams.set("h", "0".repeat(64));
      const response = await app.inject({
        method: "POST",
        url: `/page${url.search}`,
        headers: { "content-type": FORM },
        payload: ONE_CLICK_BODY,
      });
      expect(response.statusCode).toBe(401);
      expect(await currentAction()).toBeNull();
    });

    it("rejects a group outside the signed workspace", async () => {
      const response = await app.inject({
        method: "POST",
        url: unsubscribeUrl({ s: randomUUID() }),
        headers: { "content-type": FORM },
        payload: ONE_CLICK_BODY,
      });
      expect(response.statusCode).toBe(400);
      expect(await currentAction()).toBeNull();
    });

    it("rejects a request without a group target", async () => {
      const url = new URL(`http://localhost${unsubscribeUrl()}`);
      url.searchParams.delete("s");
      url.searchParams.delete("sub");
      const response = await app.inject({
        method: "POST",
        url: `/page${url.search}`,
        headers: { "content-type": FORM },
        payload: ONE_CLICK_BODY,
      });
      expect(response.statusCode).toBe(400);
      expect(await currentAction()).toBeNull();
    });

    it("accepts the RFC 8058 multipart body", async () => {
      const response = await app.inject({
        method: "POST",
        url: unsubscribeUrl(),
        headers: { "content-type": MULTIPART },
        payload: multipartBody([ONE_CLICK_PART]),
      });
      expect(response.statusCode).toBe(204);
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
    });

    it("rejects a multipart body with a bad signature without changing consent", async () => {
      const url = new URL(`http://localhost${unsubscribeUrl()}`);
      url.searchParams.set("h", "0".repeat(64));
      const response = await app.inject({
        method: "POST",
        url: `/page${url.search}`,
        headers: { "content-type": MULTIPART },
        payload: multipartBody([ONE_CLICK_PART]),
      });
      expect(response.statusCode).toBe(401);
      expect(await currentAction()).toBeNull();
    });

    it.each([
      [
        "a file",
        [
          'Content-Disposition: form-data; name="List-Unsubscribe"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nOne-Click',
        ],
      ],
      ["a duplicate field", [ONE_CLICK_PART, ONE_CLICK_PART]],
      [
        "another field",
        ['Content-Disposition: form-data; name="w"\r\n\r\nx'],
      ],
      [
        "a wrong value",
        [
          'Content-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nYes',
        ],
      ],
      ["no field", []],
    ])("rejects a multipart body with %s", async (_name, parts) => {
      const response = await app.inject({
        method: "POST",
        url: unsubscribeUrl(),
        headers: { "content-type": MULTIPART },
        payload: multipartBody(parts),
      });
      expect(response.statusCode).toBe(400);
      expect(await currentAction()).toBeNull();
    });
  });

  it("still applies the preference form body", async () => {
    const hash = new URL(
      `http://localhost${unsubscribeUrl()}`,
    ).searchParams.get("h");
    if (!hash) {
      throw new Error("Signed hash missing");
    }
    const response = await app.inject({
      method: "POST",
      url: "/page",
      headers: { "content-type": FORM },
      payload: new URLSearchParams({
        w: workspace.id,
        h: hash,
        i: "max@example.com",
        ik: "email",
        [`sub_${subscriptionGroup.id}`]: "true",
      }).toString(),
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain("success=true");
    expect(await currentAction()).toBe(SubscriptionChange.Subscribe);
  });

  function pageUrl(extra: Record<string, string> = {}) {
    const url = new URL(`http://localhost${unsubscribeUrl()}`);
    Object.entries(extra).forEach(([key, value]) =>
      url.searchParams.set(key, value),
    );
    return `/page${url.search}`;
  }

  function formBody(extra: Record<string, string> = {}) {
    const params = new URL(`http://localhost${unsubscribeUrl()}`).searchParams;
    return new URLSearchParams({
      w: workspace.id,
      h: params.get("h") ?? "",
      i: "max@example.com",
      ik: "email",
      s: subscriptionGroup.id,
      sub: "0",
      ...extra,
    }).toString();
  }

  function mockDashboardUser(workspaceIds: string[]) {
    jest.spyOn(requestContextModule, "getRequestContext").mockResolvedValue(
      ok({
        member: {
          id: randomUUID(),
          email: "member@example.com",
          emailVerified: true,
          createdAt: new Date().toISOString(),
        },
        workspace: {
          id: workspaceIds[0] ?? randomUUID(),
          name: "member-workspace",
          type: "Root",
        },
        memberRoles: workspaceIds.map((workspaceId) => ({
          workspaceId,
          workspaceName: "member-workspace",
          workspaceMemberId: randomUUID(),
          role: "Admin",
        })),
      }),
    );
  }

  describe("GET /page", () => {
    it("shows an unsubscribe button without changing consent", async () => {
      const response = await app.inject({ method: "GET", url: pageUrl() });
      expect(response.statusCode).toBe(200);
      expect(await currentAction()).toBeNull();
      expect(response.body).toContain("df-subscription-change-form");
      expect(response.body).toContain("Unsubscribe from test-group");
      expect(response.body).not.toContain("You have unsubscribed");
      expect(await currentAction()).toBeNull();
    });

    it("does not change consent for a subscribe link either", async () => {
      await app.inject({
        method: "POST",
        url: "/page",
        headers: { "content-type": FORM },
        payload: formBody(),
      });
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
      const response = await app.inject({
        method: "GET",
        url: pageUrl({ sub: "1" }),
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("df-subscription-change-form");
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
    });

    it("rejects a tampered signature", async () => {
      const response = await app.inject({
        method: "GET",
        url: pageUrl({ h: "0".repeat(64) }),
      });
      expect(response.statusCode).toBe(401);
    });

    it("serves the sandbox policy", async () => {
      const response = await app.inject({ method: "GET", url: pageUrl() });
      expect(response.headers["content-security-policy"]).toBe(
        "sandbox allow-forms",
      );
    });

    it("escapes the subscription group name", async () => {
      const payload = "<script>alert(1)</script>";
      unwrap(
        await upsertSubscriptionGroup({
          workspaceId: workspace.id,
          id: randomUUID(),
          name: payload,
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        }),
      );
      const response = await app.inject({ method: "GET", url: pageUrl() });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(payload);
      expect(response.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    });

    describe("Cancel", () => {
      function cancelHref(body: string) {
        const match = /class="[^"]*df-cancel-link[^"]*" href="([^"]*)"/.exec(
          body,
        );
        if (!match?.[1]) {
          throw new Error("Cancel link missing");
        }
        return match[1].replace(/&amp;/g, "&");
      }

      it("is a plain link on the pending unsubscribe view", async () => {
        const response = await app.inject({ method: "GET", url: pageUrl() });
        expect(response.body).toContain("df-subscription-change-form");
        expect(response.body).not.toContain("onclick");
        const href = cancelHref(response.body);
        expect(href.startsWith("?")).toBe(true);
        const params = new URLSearchParams(href.slice(1));
        expect(params.get("cancelled")).toBe("true");
        expect(params.get("s")).toBe(subscriptionGroup.id);
        expect(params.has("sub")).toBe(false);
      });

      it("leads to a confirmation and changes nothing", async () => {
        const first = await app.inject({ method: "GET", url: pageUrl() });
        const response = await app.inject({
          method: "GET",
          url: `/page${cancelHref(first.body)}`,
        });
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain("No changes made");
        expect(response.body).toContain("You're still subscribed");
        expect(response.body).not.toContain("df-subscription-change-form");
        expect(response.body).not.toContain("df-subscription-form");
        expect(await currentAction()).toBeNull();
      });

      it("ignores a change request in the cancelled state", async () => {
        const response = await app.inject({
          method: "GET",
          url: pageUrl({ cancelled: "true" }),
        });
        expect(response.body).toContain("No changes made");
        expect(response.body).not.toContain("df-subscription-change-form");
        expect(await currentAction()).toBeNull();
      });

      it("is present on the normal preference view", async () => {
        const params = new URL(`http://localhost${unsubscribeUrl()}`)
          .searchParams;
        params.delete("s");
        params.delete("sub");
        const response = await app.inject({
          method: "GET",
          url: `/page?${params.toString()}`,
        });
        expect(response.statusCode).toBe(200);
        const href = cancelHref(response.body);
        expect(new URLSearchParams(href.slice(1)).has("s")).toBe(false);
        const cancelled = await app.inject({
          method: "GET",
          url: `/page${href}`,
        });
        expect(cancelled.body).toContain("No changes made");
        expect(cancelled.body).toContain("You're still subscribed");
        expect(await currentAction()).toBeNull();
      });

      it("says not subscribed when already unsubscribed", async () => {
        await app.inject({
          method: "POST",
          url: "/page",
          headers: { "content-type": FORM },
          payload: formBody(),
        });
        const response = await app.inject({
          method: "GET",
          url: pageUrl({ cancelled: "true" }),
        });
        expect(response.body).toContain("No changes made");
        expect(response.body).toContain("You're not subscribed");
        expect(response.body).not.toContain("still subscribed");
        expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
      });

      it("rejects a tampered signature", async () => {
        const response = await app.inject({
          method: "GET",
          url: pageUrl({ cancelled: "true", h: "0".repeat(64) }),
        });
        expect(response.statusCode).toBe(401);
      });
    });
  });

  describe("POST /page subscription change button", () => {
    it("unsubscribes the group and redirects to the success state", async () => {
      const response = await app.inject({
        method: "POST",
        url: pageUrl(),
        headers: { "content-type": FORM },
        payload: formBody(),
      });
      expect(response.statusCode).toBe(302);
      const { location } = response.headers;
      if (typeof location !== "string") {
        throw new Error("Redirect location missing");
      }
      expect(location).toContain("success=true");
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);

      const page = await app.inject({
        method: "GET",
        url: location.replace("/api/public/subscription-management", ""),
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("You have unsubscribed from test-group");
      expect(page.body).not.toContain("df-subscription-change-form");
    });

    it("leaves the other groups of the channel subscribed", async () => {
      const otherGroup = unwrap(
        await upsertSubscriptionGroup({
          workspaceId: workspace.id,
          id: randomUUID(),
          name: "other-group",
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        }),
      );
      const otherAction = async () => {
        const assignment = await getSubscriptionGroupWithAssignment({
          workspaceId: workspace.id,
          userId,
          subscriptionGroupId: otherGroup.id,
        });
        if (!assignment) {
          throw new Error("Subscription group assignment missing");
        }
        return getSubscriptionGroupDetails(assignment).action;
      };
      expect(await otherAction()).toBeNull();
      const response = await app.inject({
        method: "POST",
        url: pageUrl(),
        headers: { "content-type": FORM },
        payload: formBody(),
      });
      expect(response.statusCode).toBe(302);
      expect(await currentAction()).toBe(SubscriptionChange.Unsubscribe);
      expect(await otherAction()).not.toBe(SubscriptionChange.Unsubscribe);
    });

    it("rejects a tampered signature without changing consent", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/page",
        headers: { "content-type": FORM },
        payload: formBody({ h: "0".repeat(64) }),
      });
      expect(response.statusCode).toBe(401);
      expect(await currentAction()).toBeNull();
    });

    it("rejects a group outside the signed workspace", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/page",
        headers: { "content-type": FORM },
        payload: formBody({ s: randomUUID() }),
      });
      expect(response.statusCode).toBe(400);
      expect(await currentAction()).toBeNull();
    });
  });

  describe("preview", () => {
    function previewUrl(workspaceId: string) {
      return `/page?${new URLSearchParams({
        w: workspaceId,
        h: "preview-hash",
        i: "preview@example.com",
        ik: "email",
        isPreview: "true",
      }).toString()}`;
    }

    it("rejects an unauthenticated request and renders nothing", async () => {
      jest
        .spyOn(requestContextModule, "getRequestContext")
        .mockResolvedValue(
          err({ type: RequestContextErrorType.NotAuthenticated }),
        );
      const response = await app.inject({
        method: "GET",
        url: previewUrl(workspace.id),
      });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain(subscriptionGroup.name);
      expect(response.body).not.toContain("<html");
    });

    it("rejects a user without access to the workspace", async () => {
      mockDashboardUser([randomUUID()]);
      const response = await app.inject({
        method: "GET",
        url: previewUrl(workspace.id),
      });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain(subscriptionGroup.name);
    });

    it("renders for an authenticated user with the sandbox policy", async () => {
      mockDashboardUser([workspace.id]);
      const response = await app.inject({
        method: "GET",
        url: previewUrl(workspace.id),
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(subscriptionGroup.name);
      expect(response.headers["content-security-policy"]).toBe(
        "sandbox allow-forms",
      );
    });

    it("answers a preference form POST with a static notice", async () => {
      const spy = jest.spyOn(requestContextModule, "getRequestContext");
      const response = await app.inject({
        method: "POST",
        url: "/page",
        headers: { "content-type": FORM },
        payload: formBody({
          isPreview: "true",
          s: "",
          sub: "",
          [`sub_${subscriptionGroup.id}`]: "true",
        }),
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.headers["content-security-policy"]).toBe(
        "sandbox allow-forms",
      );
      expect(response.body).toContain("Preview only");
      expect(response.body).toContain("Changes are not saved in preview.");
      expect(response.body).not.toContain(workspace.name);
      expect(response.body).not.toContain(subscriptionGroup.name);
      expect(response.body).not.toContain(workspace.id);
      expect(response.body).not.toContain("max@example.com");
      expect(spy).not.toHaveBeenCalled();
      expect(await currentAction()).toBeNull();
    });

    it("answers a change button POST with the same notice", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/page",
        headers: { "content-type": FORM },
        payload: formBody({ isPreview: "true" }),
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("Changes are not saved in preview.");
      expect(response.headers.location).toBeUndefined();
      expect(await currentAction()).toBeNull();
    });

    it("answers a preview cancel without authentication or data", async () => {
      const spy = jest.spyOn(requestContextModule, "getRequestContext");
      const response = await app.inject({
        method: "GET",
        url: `${previewUrl(workspace.id)}&cancelled=true`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("No changes made");
      expect(response.body).not.toContain(workspace.name);
      expect(response.body).not.toContain(subscriptionGroup.name);
      expect(spy).not.toHaveBeenCalled();
    });

    describe("links rendered in a preview for a real contact", () => {
      function realPreviewParams() {
        return new URL(
          generateSubscriptionChangeUrl({
            workspaceId: workspace.id,
            userId,
            subscriptionSecret,
            identifier: "max@example.com",
            identifierKey: "email",
            changedSubscription: subscriptionGroup.id,
            subscriptionChange: SubscriptionChange.Unsubscribe,
            isPreview: true,
          }),
        ).searchParams;
      }

      it.each([
        ["present", "true"],
        ["altered", "false"],
        ["removed", null],
      ])(
        "never change consent with the flag %s",
        async (_name, flag) => {
          const params = realPreviewParams();
          if (flag === null) {
            params.delete("isPreview");
          } else {
            params.set("isPreview", flag);
          }
          const oneClick = await app.inject({
            method: "POST",
            url: `/page?${params.toString()}`,
            headers: { "content-type": FORM },
            payload: ONE_CLICK_BODY,
          });
          expect([400, 401]).toContain(oneClick.statusCode);
          const form = await app.inject({
            method: "POST",
            url: "/page",
            headers: { "content-type": FORM },
            payload: new URLSearchParams({
              w: workspace.id,
              h: params.get("h") ?? "",
              i: "max@example.com",
              ik: "email",
              s: subscriptionGroup.id,
              sub: "0",
              ...(flag === null ? {} : { isPreview: flag }),
            }).toString(),
          });
          expect(form.headers.location).toBeUndefined();
          expect(await currentAction()).toBeNull();
        },
      );
    });
  });
});
