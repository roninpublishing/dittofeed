import type { Config } from "./config";

jest.mock("dotenv", () => ({
  __esModule: true,
  default: { config: () => ({}) },
  config: () => ({}),
}));

function isolatedConfig(overrides: Record<string, string> = {}): Config {
  const previous = process.env;
  process.env = { ...previous };
  delete process.env.HUBSPOT_ENABLED;
  Object.assign(process.env, overrides);
  process.env.SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
  let settings: Config | undefined;
  try {
    jest.isolateModules(() => {
      settings = jest
        .requireActual<{ default: () => Config }>("./config")
        .default();
    });
    if (!settings) throw new Error("Configuration was not loaded");
    return settings;
  } finally {
    process.env = previous;
  }
}

describe("hubspot flag", () => {
  it("defaults to disabled", () => {
    expect(isolatedConfig().hubspotEnabled).toBe(false);
  });

  it("enables only on an explicit true", () => {
    expect(isolatedConfig({ HUBSPOT_ENABLED: "true" }).hubspotEnabled).toBe(
      true,
    );
    expect(isolatedConfig({ HUBSPOT_ENABLED: "false" }).hubspotEnabled).toBe(
      false,
    );
  });
});
