import {
  accountCapabilities,
  canAuthenticateDomain,
  canCheckDomainAccount,
  canInspectConnection,
  domainAuthenticationAccounts,
  managesWebhookByApi,
  needsManualWebhook,
  offeredLanes,
  offersDomainAuthentication,
  offersIps,
  offersPools,
  offersProviderSettings,
  parseCapabilities,
} from "./capabilityState";

const sendGridCapabilities = {
  automatic: true,
  pool: true,
  ip: true,
  multiIp: true,
  rawIp: false,
  idempotency: "none",
  lookupByMetadata: false,
  domainAuthentication: true,
  webhookManagement: "api",
  settingsGroups: ["domain_authentication", "tracking", "event_webhook"],
};

const telnyxCapabilities = {
  automatic: true,
  pool: false,
  ip: false,
  multiIp: false,
  rawIp: false,
  idempotency: "key_24h",
  lookupByMetadata: true,
  domainAuthentication: false,
  webhookManagement: "manual_only",
  settingsGroups: ["tracking", "domains", "webhooks"],
};

const writable = {
  allowProviderWrites: true,
  hasManagementKey: true,
  connectionId: "c1",
};

const sendGrid = {
  id: "a",
  provider: "SendGrid",
  capabilities: sendGridCapabilities,
  ...writable,
};
const telnyx = {
  id: "b",
  provider: "Telnyx",
  capabilities: telnyxCapabilities,
  ...writable,
};
const madeUpWithSendGrid = {
  id: "c",
  provider: "Acme",
  capabilities: sendGridCapabilities,
  ...writable,
};
const madeUpWithTelnyx = {
  id: "d",
  provider: "Acme",
  capabilities: telnyxCapabilities,
  ...writable,
};

describe("parseCapabilities", () => {
  it("reads every field", () => {
    expect(parseCapabilities(sendGridCapabilities)).toEqual(
      sendGridCapabilities,
    );
  });

  it("treats missing or malformed values as not offered", () => {
    expect(parseCapabilities(undefined)).toEqual({
      automatic: false,
      pool: false,
      ip: false,
      multiIp: false,
      rawIp: false,
      idempotency: "none",
      lookupByMetadata: false,
      domainAuthentication: false,
      webhookManagement: "manual_only",
      settingsGroups: [],
    });
    expect(
      parseCapabilities({ pool: "yes", settingsGroups: ["a", 1] }),
    ).toMatchObject({ pool: false, settingsGroups: ["a"] });
    expect(accountCapabilities(undefined).ip).toBe(false);
  });
});

describe("lane gating", () => {
  it("offers pool and IP lanes to a SendGrid-shaped account", () => {
    expect(offersIps(sendGrid)).toBe(true);
    expect(offersPools(sendGrid)).toBe(true);
    expect(offeredLanes(sendGrid)).toEqual(["automatic", "pool", "ip"]);
  });

  it("offers only automatic to a Telnyx-shaped account", () => {
    expect(offersIps(telnyx)).toBe(false);
    expect(offersPools(telnyx)).toBe(false);
    expect(offeredLanes(telnyx)).toEqual(["automatic"]);
  });

  it("does not fall back to the provider name when capabilities are absent", () => {
    const bare = { provider: "SendGrid" };
    expect(offersIps(bare)).toBe(false);
    expect(offersPools(bare)).toBe(false);
    expect(offersDomainAuthentication(bare)).toBe(false);
  });
});

describe("domain authentication gating", () => {
  it("allows SendGrid-shaped and blocks Telnyx-shaped accounts", () => {
    expect(offersDomainAuthentication(sendGrid)).toBe(true);
    expect(canAuthenticateDomain(sendGrid)).toBe(true);
    expect(canCheckDomainAccount(sendGrid)).toBe(true);
    expect(offersDomainAuthentication(telnyx)).toBe(false);
    expect(canAuthenticateDomain(telnyx)).toBe(false);
    expect(canCheckDomainAccount(telnyx)).toBe(false);
  });

  it("still needs provider write access", () => {
    expect(
      canAuthenticateDomain({ ...sendGrid, allowProviderWrites: false }),
    ).toBe(false);
    expect(
      canAuthenticateDomain({ ...sendGrid, connectionId: undefined }),
    ).toBe(false);
    expect(
      canCheckDomainAccount({ ...sendGrid, hasManagementKey: false }),
    ).toBe(false);
  });

  it("filters the account list by capability", () => {
    expect(
      domainAuthenticationAccounts([sendGrid, telnyx, madeUpWithSendGrid]).map(
        (item) => item.id,
      ),
    ).toEqual(["a", "c"]);
  });
});

describe("webhook and settings gating", () => {
  it("separates api management from manual setup", () => {
    expect(managesWebhookByApi(sendGrid)).toBe(true);
    expect(needsManualWebhook(sendGrid)).toBe(false);
    expect(managesWebhookByApi(telnyx)).toBe(false);
    expect(needsManualWebhook(telnyx)).toBe(true);
  });

  it("requires a management key only when the webhook is managed by api", () => {
    expect(canInspectConnection({ ...sendGrid, hasManagementKey: false })).toBe(
      false,
    );
    expect(canInspectConnection(sendGrid)).toBe(true);
    expect(canInspectConnection({ ...telnyx, hasManagementKey: false })).toBe(
      true,
    );
  });

  it("offers provider settings only to a provider that declares groups", () => {
    expect(offersProviderSettings(sendGrid)).toBe(true);
    expect(offersProviderSettings(telnyx)).toBe(true);
    expect(
      offersProviderSettings({
        ...telnyx,
        capabilities: { ...telnyxCapabilities, settingsGroups: [] },
      }),
    ).toBe(false);
    expect(offersProviderSettings({ id: "x" })).toBe(false);
  });
});

describe("gating is by capability, not provider name", () => {
  it("treats a made-up provider with SendGrid capabilities like SendGrid", () => {
    expect(offersIps(madeUpWithSendGrid)).toBe(true);
    expect(offersPools(madeUpWithSendGrid)).toBe(true);
    expect(canAuthenticateDomain(madeUpWithSendGrid)).toBe(true);
    expect(managesWebhookByApi(madeUpWithSendGrid)).toBe(true);
    expect(offeredLanes(madeUpWithSendGrid)).toEqual(offeredLanes(sendGrid));
  });

  it("treats a made-up provider with Telnyx capabilities like Telnyx", () => {
    expect(offersIps(madeUpWithTelnyx)).toBe(false);
    expect(offersPools(madeUpWithTelnyx)).toBe(false);
    expect(canAuthenticateDomain(madeUpWithTelnyx)).toBe(false);
    expect(needsManualWebhook(madeUpWithTelnyx)).toBe(true);
    expect(offeredLanes(madeUpWithTelnyx)).toEqual(offeredLanes(telnyx));
  });
});
