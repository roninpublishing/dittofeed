import { startHubspotIntegrationWorkflow } from "backend-lib/src/integrations/hubspot/signalUtils";
import { IncomingMessage, ServerResponse } from "http";
import { OAUTH_COOKIE_NAME } from "isomorphic-lib/src/constants";
import { Socket } from "net";
import { ok } from "neverthrow";

import { getServerSideProps } from "./[provider].page";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const csrf = "csrf-token";
const mockConfig = {
  dashboardUrl: "http://localhost:3000",
  hubspotClientId: "client-id",
  hubspotClientSecret: "client-secret",
  hubspotEnabled: false,
};
const mockDfContext = {
  workspace: { id: workspaceId },
  member: { id: "22222222-2222-4222-8222-222222222222" },
};

const mockAxios = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockAxios(...args),
}));
jest.mock("backend-lib/src/config", () => ({
  __esModule: true,
  default: () => mockConfig,
}));
jest.mock("backend-lib/src/db", () => ({
  insert: jest.fn(() => Promise.resolve(ok(undefined))),
  upsert: jest.fn(() => Promise.resolve(ok(undefined))),
}));
jest.mock("backend-lib/src/gmail", () => ({
  handleGmailCallback: jest.fn(),
}));
jest.mock("backend-lib/src/integrations", () => ({
  findEnrichedIntegration: jest.fn(() => Promise.resolve(ok(null))),
}));
jest.mock("backend-lib/src/integrations/hubspot/signalUtils", () => ({
  startHubspotIntegrationWorkflow: jest.fn(),
}));
jest.mock("backend-lib/src/logger", () => ({
  __esModule: true,
  default: () => ({ error: jest.fn(), info: jest.fn() }),
}));
jest.mock("../../../lib/requestContext", () => ({
  requestContext:
    (handler: (context: unknown, auth: unknown) => unknown) =>
    (context: unknown) =>
      handler(context, mockDfContext),
}));

const mockStart = jest.mocked(startHubspotIntegrationWorkflow);

const validState = Buffer.from(JSON.stringify({ csrf, workspaceId })).toString(
  "base64url",
);

function callback({
  provider,
  state,
  cookie = csrf,
}: {
  provider: string;
  state?: string;
  cookie?: string;
}) {
  const req = Object.assign(new IncomingMessage(new Socket()), {
    cookies: { [OAUTH_COOKIE_NAME]: cookie },
  });
  return getServerSideProps({
    req,
    res: new ServerResponse(req),
    query: { code: "auth-code", provider, ...(state ? { state } : {}) },
    resolvedUrl: "/oauth2/callback",
  });
}

beforeEach(() => {
  mockConfig.hubspotEnabled = false;
  mockAxios.mockResolvedValue({
    data: {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      access_token: "access",
      // eslint-disable-next-line @typescript-eslint/naming-convention
      refresh_token: "refresh",
      // eslint-disable-next-line @typescript-eslint/naming-convention
      expires_in: 1800,
    },
  });
});

describe("hubspot oauth callback", () => {
  it("responds as an unsupported provider when the flag is false", async () => {
    const unsupported = await callback({
      provider: "unsupported",
      state: validState,
    });
    const hubspot = await callback({ provider: "hubspot", state: validState });
    expect(hubspot).toEqual(unsupported);
    expect(hubspot).toEqual({
      redirect: { permanent: false, destination: "/" },
    });
    expect(mockAxios).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("rejects a missing state when the flag is true", async () => {
    mockConfig.hubspotEnabled = true;
    await expect(callback({ provider: "hubspot" })).resolves.toEqual({
      redirect: { permanent: false, destination: "/" },
    });
    expect(mockAxios).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("rejects a state that does not match the csrf cookie when the flag is true", async () => {
    mockConfig.hubspotEnabled = true;
    await expect(
      callback({ provider: "hubspot", state: validState, cookie: "other" }),
    ).resolves.toEqual({ redirect: { permanent: false, destination: "/" } });
    expect(mockAxios).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("exchanges the code and starts the workflow with a valid state when the flag is true", async () => {
    mockConfig.hubspotEnabled = true;
    await expect(
      callback({ provider: "hubspot", state: validState }),
    ).resolves.toEqual({
      redirect: { permanent: false, destination: "/settings" },
    });
    expect(mockAxios).toHaveBeenCalledTimes(1);
    expect(mockStart).toHaveBeenCalledWith({ workspaceId });
  });
});
