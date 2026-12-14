import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { parseDefaultSender } from "isomorphic-lib/src/defaultSender";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { FeatureNamesEnum } from "isomorphic-lib/src/types";

import { db } from "./db";
import { feature } from "./db/schema";
import {
  DefaultSenderError,
  getDefaultSender,
  setDefaultSender,
} from "./defaultSender";
import { createWorkspace } from "./workspaces";

describe("parseDefaultSender", () => {
  it.each([
    ["news@ronin.example", null, "news@ronin.example"],
    ["Ronin Weekly <news@ronin.example>", "Ronin Weekly", "news@ronin.example"],
    [
      '"Ronin, Weekly" <news@ronin.example>',
      "Ronin, Weekly",
      "news@ronin.example",
    ],
    ["  Ronin <news@ronin.example>  ", "Ronin", "news@ronin.example"],
  ])("accepts %j", (input, name, address) => {
    expect(parseDefaultSender(input)).toEqual({
      name,
      address,
      sender: input.trim(),
    });
  });

  it.each([
    "",
    "   ",
    "news",
    "news@ronin",
    "<news@ronin.example>",
    "Ronin <news@ronin.example",
    "Ronin <a@ronin.example> <b@ronin.example>",
    "a@ronin.example, b@ronin.example",
    "Ronin, Weekly <news@ronin.example>",
    "Ronin <news@ronin.example>\nBcc: x@ronin.example",
    '{{ user.accountManager | default: "hello@company.com"}}',
    `${"a".repeat(250)}@ronin.example`,
  ])("rejects %j", (input) => {
    expect(parseDefaultSender(input)).toBeNull();
  });
});

describe("default sender storage", () => {
  let workspaceId: string;

  beforeEach(async () => {
    workspaceId = unwrap(await createWorkspace({ name: randomUUID() })).id;
  });

  it("stores one value per workspace in the feature table", async () => {
    await setDefaultSender({ workspaceId, sender: "a@ronin.example" });
    await setDefaultSender({ workspaceId, sender: "Ronin <b@ronin.example>" });
    const rows = await db()
      .select()
      .from(feature)
      .where(eq(feature.workspaceId, workspaceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe(FeatureNamesEnum.DefaultSender);
    expect(await getDefaultSender(workspaceId)).toBe("Ronin <b@ronin.example>");
    await setDefaultSender({ workspaceId, sender: null });
    expect(await getDefaultSender(workspaceId)).toBeNull();
    expect(
      await db()
        .select()
        .from(feature)
        .where(eq(feature.workspaceId, workspaceId)),
    ).toHaveLength(0);
  });

  it("isolates workspaces", async () => {
    const other = unwrap(await createWorkspace({ name: randomUUID() })).id;
    await setDefaultSender({ workspaceId, sender: "a@ronin.example" });
    expect(await getDefaultSender(other)).toBeNull();
  });

  it("throws a typed error for an invalid sender", async () => {
    await expect(
      setDefaultSender({ workspaceId, sender: "nope" }),
    ).rejects.toBeInstanceOf(DefaultSenderError);
  });
});
