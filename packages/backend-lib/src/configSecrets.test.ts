import { readFileSync } from "fs";
import { join } from "path";
import pino from "pino";
import { Writable } from "stream";

import config, {
  PUBLISHED_SECRET_KEYS,
  redactConfigSecrets,
  SECRETS,
} from "./config";
import { redactedSecretPaths } from "./logger";

const SENTINEL = "fake-temporal-api-key-sentinel-3f9a1c";

describe("Temporal API key secrecy", () => {
  it("is a configured secret", () => {
    expect(SECRETS.has("temporalApiKey")).toBe(true);
    expect(redactedSecretPaths).toEqual(
      expect.arrayContaining(["temporalApiKey", "*.temporalApiKey"]),
    );
  });

  it.each([
    ["top level", (value: string) => ({ temporalApiKey: value })],
    ["nested", (value: string) => ({ config: { temporalApiKey: value } })],
  ])("redacts %s log fields", (_name, build) => {
    let output = "";
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    pino({ redact: redactedSecretPaths }, destination).info(
      build(SENTINEL),
      "config",
    );
    expect(output).toContain("[Redacted]");
    expect(output).not.toContain(SENTINEL);
  });

  it("is masked in the config printed by the admin CLI", () => {
    const printed = redactConfigSecrets({
      ...config(),
      temporalApiKey: SENTINEL,
    });
    expect(printed.temporalApiKey).toBe("****");
    expect(JSON.stringify(printed)).not.toContain(SENTINEL);
    expect(printed.temporalAddress).toBe(config().temporalAddress);
  });
});

describe("published SECRET_KEY defaults", () => {
  it.each(["docker-compose.lite.yaml", "docker-compose.ee.yaml"])(
    "includes the default shipped in %s",
    (file) => {
      const compose = readFileSync(
        join(__dirname, "..", "..", "..", file),
        "utf8",
      );
      const shipped = /SECRET_KEY: \$\{SECRET_KEY:-([^}]+)\}/.exec(
        compose,
      )?.[1];
      expect(shipped).toBeDefined();
      expect(PUBLISHED_SECRET_KEYS.has(shipped ?? "")).toBe(true);
    },
  );
});
