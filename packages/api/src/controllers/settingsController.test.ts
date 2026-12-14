import { db } from "backend-lib/src/db";
import { defaultEmailProvider, emailProvider } from "backend-lib/src/db/schema";
import { upsertEmailProvider } from "backend-lib/src/messaging/email";
import { getSecretAvailability } from "backend-lib/src/secrets";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { SecretNames } from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { EmailProviderType } from "isomorphic-lib/src/types";

import secretsController from "./secretsController";
import settingsController from "./settingsController";

// Historical rows must not make a removed provider selectable again.
describe("email provider defaults", () => {
  let app: FastifyInstance;
  let workspaceId: string;
  let retainedProviderId: string;

  beforeEach(async () => {
    const workspace = await createWorkspace({ name: randomUUID() }).then(
      unwrap,
    );
    workspaceId = workspace.id;
    const provider = await upsertEmailProvider({
      workspaceId,
      setDefault: true,
      config: { type: EmailProviderType.Test },
    });
    retainedProviderId = provider.id;
    app = fastify();
    await app.register(settingsController);
    await app.register(secretsController, { prefix: "/secrets" });
  });

  afterEach(async () => {
    await app.close();
  });

  it.each([
    ["PostMark", "id"],
    ["PostMark", "type"],
    ["MailChimp", "id"],
    ["MailChimp", "type"],
    ["Resend", "id"],
    ["Resend", "type"],
  ])("rejects historical %s selected by %s", async (type, selection) => {
    const [retired] = await db()
      .insert(emailProvider)
      .values({ workspaceId, type })
      .returning({ id: emailProvider.id });
    if (!retired) throw new Error("Fixture provider was not inserted");
    const response = await app.inject({
      method: "PUT",
      url: "/email-providers/default",
      payload: {
        workspaceId,
        fromAddress: null,
        ...(selection === "id"
          ? { emailProviderId: retired.id }
          : { emailProvider: type }),
      },
    });
    expect(response.statusCode).toBe(400);
    const selected = await db().query.defaultEmailProvider.findFirst({
      where: (table) => eq(table.workspaceId, workspaceId),
    });
    expect(selected?.emailProviderId).toBe(retainedProviderId);
  });

  it("still selects a supported workspace provider", async () => {
    const supported = await upsertEmailProvider({
      workspaceId,
      config: { type: EmailProviderType.SendGrid },
    });
    const response = await app.inject({
      method: "PUT",
      url: "/email-providers/default",
      payload: {
        workspaceId,
        emailProviderId: supported.id,
        fromAddress: "sender@example.com",
      },
    });
    expect(response.statusCode).toBe(201);
    const selected = await db().query.defaultEmailProvider.findFirst({
      where: (table) => eq(table.workspaceId, workspaceId),
    });
    expect(selected?.emailProviderId).toBe(supported.id);
    expect(selected?.fromAddress).toBe("sender@example.com");
  });

  it.each([true, false])(
    "persists Telnyx sandbox mode %s through partial settings without replacing credentials",
    async (sandboxMode) => {
      await upsertEmailProvider({
        workspaceId,
        config: {
          type: EmailProviderType.Telnyx,
          apiKey: "private-api-key",
          publicKey: "webhook-public-key",
          sandboxMode: !sandboxMode,
        },
      });
      const response = await app.inject({
        method: "PUT",
        url: "/secrets/",
        payload: {
          workspaceId,
          name: SecretNames.Telnyx,
          configValue: { type: EmailProviderType.Telnyx, sandboxMode },
        },
      });
      expect(response.statusCode).toBe(204);
      const secret = await db().query.secret.findFirst({
        where: (table, { and }) =>
          and(
            eq(table.workspaceId, workspaceId),
            eq(table.name, SecretNames.Telnyx),
          ),
      });
      expect(secret?.configValue).toEqual({
        type: EmailProviderType.Telnyx,
        apiKey: "private-api-key",
        publicKey: "webhook-public-key",
        sandboxMode,
      });
      const availability = await getSecretAvailability({
        workspaceId,
        names: [SecretNames.Telnyx],
      });
      expect(availability[0]?.configValue).toEqual({
        type: true,
        apiKey: true,
        publicKey: true,
        sandboxMode,
      });
    },
  );
});

describe("default sender", () => {
  let app: FastifyInstance;
  let workspaceId: string;

  beforeEach(async () => {
    const workspace = await createWorkspace({ name: randomUUID() }).then(
      unwrap,
    );
    workspaceId = workspace.id;
    app = fastify();
    await app.register(settingsController);
  });

  afterEach(async () => {
    await app.close();
  });

  const read = async () =>
    (
      await app.inject({
        method: "GET",
        url: "/default-sender",
        query: { workspaceId },
      })
    ).json<{ sender: string | null }>().sender;

  const save = (sender: string | null) =>
    app.inject({
      method: "PUT",
      url: "/default-sender",
      payload: { workspaceId, sender },
    });

  it("saves without any email provider and clears again", async () => {
    expect(await read()).toBeNull();
    const saved = await save("  Ronin Weekly <news@ronin.example>  ");
    expect(saved.statusCode).toBe(200);
    expect(saved.json<{ sender: string }>().sender).toBe(
      "Ronin Weekly <news@ronin.example>",
    );
    expect(await read()).toBe("Ronin Weekly <news@ronin.example>");
    expect((await save("")).statusCode).toBe(200);
    expect(await read()).toBeNull();
  });

  it.each([
    "not an address",
    "Two <a@ronin.example>, <b@ronin.example>",
    "<a@ronin.example>",
    "Name <a@ronin.example>\r\nBcc: x@ronin.example",
    '{{ user.accountManager | default: "hello@company.com"}}',
  ])("rejects %j and keeps the stored value", async (invalid) => {
    await save("kept@ronin.example");
    const response = await save(invalid);
    expect(response.statusCode).toBe(400);
    expect(await read()).toBe("kept@ronin.example");
  });

  it("reads the legacy default From only until a sender is saved", async () => {
    const provider = await upsertEmailProvider({
      workspaceId,
      setDefault: true,
      config: { type: EmailProviderType.Test },
    });
    await db()
      .update(defaultEmailProvider)
      .set({ fromAddress: "legacy@ronin.example" })
      .where(eq(defaultEmailProvider.workspaceId, workspaceId));
    expect(await read()).toBe("legacy@ronin.example");
    await save("new@ronin.example");
    expect(await read()).toBe("new@ronin.example");
    await save(null);
    expect(await read()).toBeNull();
    const row = await db().query.defaultEmailProvider.findFirst({
      where: eq(defaultEmailProvider.workspaceId, workspaceId),
    });
    expect(row?.emailProviderId).toBe(provider.id);
    expect(row?.fromAddress).toBeNull();
  });
});
