import {
  AccountForm,
  buildAccountBody,
  isWebhookPublicKey,
  webhookKeyError,
  WEBHOOK_KEY_ERROR,
} from "./accountEditorState";

const key = `${"A".repeat(43)}=`;

const form: AccountForm = {
  workspaceId: "w",
  provider: "SendGrid",
  name: " Alpha ",
  region: "eu",
  username: "",
  callbackBaseUrl: "",
  managementKey: "",
  apiKey: "",
  webhookKey: "",
  sandboxMode: true,
  trialAccount: false,
  domains: "a.com, b.com\na.com",
  emails: "x@a.com",
};

describe("webhook public key", () => {
  it("accepts 44 character base64 ending in =", () => {
    expect(isWebhookPublicKey(key)).toBe(true);
    expect(webhookKeyError(` ${key} `)).toBeNull();
    expect(webhookKeyError("")).toBeNull();
  });

  it("rejects other shapes", () => {
    expect(webhookKeyError("A".repeat(44))).toBe(WEBHOOK_KEY_ERROR);
    expect(webhookKeyError(`${"A".repeat(42)}=`)).toBe(WEBHOOK_KEY_ERROR);
    expect(webhookKeyError(`${"A".repeat(43)}==`)).toBe(WEBHOOK_KEY_ERROR);
    expect(webhookKeyError(`${"A".repeat(42)}-=`)).toBe(WEBHOOK_KEY_ERROR);
  });
});

describe("buildAccountBody", () => {
  it("builds a minimal SendGrid body", () => {
    expect(buildAccountBody(form)).toEqual({
      ok: true,
      body: {
        workspaceId: "w",
        name: "Alpha",
        provider: "SendGrid",
        region: "eu",
        senderEmails: ["x@a.com"],
      },
    });
  });

  it("builds a full SendGrid body without Telnyx keys", () => {
    const result = buildAccountBody({
      ...form,
      id: "i",
      username: " sub ",
      callbackBaseUrl: " https://h.example ",
      managementKey: " m ",
      apiKey: " k ",
      webhookKey: key,
    });
    expect(result).toEqual({
      ok: true,
      body: {
        workspaceId: "w",
        id: "i",
        name: "Alpha",
        provider: "SendGrid",
        region: "eu",
        username: "sub",
        callbackBaseUrl: "https://h.example",
        managementApiKey: "m",
        apiKey: "k",
        senderEmails: ["x@a.com"],
      },
    });
  });

  it("builds a minimal Telnyx body without region or username", () => {
    expect(
      buildAccountBody({ ...form, provider: "Telnyx", username: "u" }),
    ).toEqual({
      ok: true,
      body: {
        workspaceId: "w",
        name: "Alpha",
        provider: "Telnyx",
        sandboxMode: true,
        trialAccount: false,
        senderDomains: ["a.com", "b.com"],
        senderEmails: ["x@a.com"],
      },
    });
  });

  it("builds a full Telnyx body", () => {
    expect(
      buildAccountBody({
        ...form,
        provider: "Telnyx",
        id: "i",
        sandboxMode: false,
        trialAccount: true,
        callbackBaseUrl: "https://h.example",
        managementKey: "m",
        apiKey: "k",
        webhookKey: key,
      }),
    ).toEqual({
      ok: true,
      body: {
        workspaceId: "w",
        id: "i",
        name: "Alpha",
        provider: "Telnyx",
        apiKey: "k",
        managementApiKey: "m",
        webhookPublicKey: key,
        sandboxMode: false,
        trialAccount: true,
        callbackBaseUrl: "https://h.example",
        senderDomains: ["a.com", "b.com"],
        senderEmails: ["x@a.com"],
      },
    });
  });

  it("rejects a malformed Telnyx webhook key", () => {
    expect(
      buildAccountBody({ ...form, provider: "Telnyx", webhookKey: "short" }),
    ).toEqual({ ok: false, error: WEBHOOK_KEY_ERROR });
  });
});
