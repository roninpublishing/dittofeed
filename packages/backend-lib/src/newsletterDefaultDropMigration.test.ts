/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion */
import { randomUUID } from "crypto";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { NodePgSession } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import fs from "fs";
import os from "os";
import path from "path";
import { Client, Pool } from "pg";

import { databaseUrlWithoutName } from "./config";

const FOLDER = path.join(__dirname, "..", "drizzle");
const TARGET = "0032_drop_newsletter_default";

function urlFor(database: string) {
  const url = new URL(databaseUrlWithoutName());
  url.pathname = database;
  return url.toString();
}

async function admin<T>(action: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(databaseUrlWithoutName());
  await client.connect();
  try {
    return await action(client);
  } finally {
    await client.end();
  }
}

type Kind = "automatic" | "pool" | "ip" | "none";

interface Seeded {
  publisher: string;
  account: string;
  ip: string;
  pool: string;
  newsletters: { id: string; kind: Kind }[];
}

describe("newsletter default drop migration", () => {
  const template = `dittofeed_default_drop_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(
      path.join(os.tmpdir(), "default-drop-migration-"),
    );
    fs.cpSync(FOLDER, scratchFolder, { recursive: true });
    const journalPath = path.join(scratchFolder, "meta", "_journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    journal.entries = journal.entries.filter((entry) => entry.tag < TARGET);
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    target = fs
      .readFileSync(path.join(FOLDER, `${TARGET}.sql`), "utf8")
      .split("--> statement-breakpoint");
    await admin((client) => client.query(`CREATE DATABASE ${template}`));
    const pool = new Pool({ connectionString: urlFor(template) });
    try {
      const migrations = readMigrationFiles({
        migrationsFolder: scratchFolder,
      });
      for (const migration of migrations) {
        const first = migration.sql[0];
        const lastIndex = migration.sql.length - 1;
        const last = migration.sql[lastIndex];
        if (
          first &&
          last &&
          /^\s*BEGIN;/.test(first) &&
          /COMMIT;\s*$/.test(last)
        ) {
          migration.sql[0] = first.replace(/^\s*BEGIN;\s*/, "");
          migration.sql[lastIndex] = last.replace(/\s*COMMIT;\s*$/, "");
        }
      }
      const dialect = new PgDialect();
      const session = new NodePgSession<
        Record<string, never>,
        Record<string, never>
      >(pool, dialect, undefined);
      await dialect.migrate(migrations, session, {
        migrationsFolder: scratchFolder,
      });
    } finally {
      await pool.end();
    }
  }, 300_000);

  afterAll(async () => {
    fs.rmSync(scratchFolder, { recursive: true, force: true });
    await admin(async (client) => {
      for (const name of [...scratchNames, template]) {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      }
    });
  });

  async function scratch(): Promise<Client> {
    const name = `dittofeed_default_drop_${randomUUID().replace(/-/g, "")}`;
    scratchNames.push(name);
    await admin((client) =>
      client.query(`CREATE DATABASE ${name} TEMPLATE ${template}`),
    );
    const client = new Client(urlFor(name));
    await client.connect();
    return client;
  }

  async function runTarget(client: Client) {
    await client.query("BEGIN");
    try {
      for (const statement of target) {
        await client.query(statement);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  async function defaultsTable(client: Client) {
    const result = await client.query<{ name: string | null }>(
      `SELECT to_regclass('"NewsletterDefault"') AS name`,
    );
    return result.rows[0]!.name;
  }

  async function seed(client: Client, kinds: Kind[]): Promise<Seeded> {
    const publisher = randomUUID();
    const account = randomUUID();
    const ip = randomUUID();
    const pool = randomUUID();
    await client.query(
      `INSERT INTO "Workspace" (id, name) VALUES ($1, 'default-drop-publisher')`,
      [publisher],
    );
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      publisher,
    ]);
    await client.query(
      `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $2, 'own account')`,
      [account, publisher],
    );
    await client.query(
      `INSERT INTO "SendingIp" (id, "publisherId", "accountId", address, "hourlyLimit", "dailyLimit")
       VALUES ($1, $2, $3, '192.0.2.99', 1, 1)`,
      [ip, publisher, account],
    );
    await client.query(
      `INSERT INTO "SendingPool" (id, "publisherId", "accountId", name, "providerPoolName")
       VALUES ($1, $2, $3, 'own pool', 'own')`,
      [pool, publisher, account],
    );
    const selections: Record<Kind, unknown> = {
      automatic: { accountId: account, mode: "automatic" },
      pool: { accountId: account, mode: "pool", poolId: pool },
      ip: { accountId: account, mode: "ip", ipId: ip },
      none: null,
    };
    const newsletters: { id: string; kind: Kind }[] = [];
    for (const kind of kinds) {
      const id = randomUUID();
      newsletters.push({ id, kind });
      await client.query(`INSERT INTO "Workspace" (id, name) VALUES ($1, $2)`, [
        id,
        `default-drop-newsletter-${kind}-${id}`,
      ]);
      await client.query(
        `INSERT INTO "Newsletter" ("workspaceId", "publisherId", "slug") VALUES ($1, $2, $3)`,
        [id, publisher, `default-drop-${id}`],
      );
      await client.query(
        `INSERT INTO "NewsletterDefault" ("newsletterId", "selection") VALUES ($1, $2::jsonb)`,
        [id, JSON.stringify(selections[kind])],
      );
    }
    return { publisher, account, ip, pool, newsletters };
  }

  // routing policy fixture
  async function route(
    client: Client,
    seeded: Seeded,
    newsletterId: string,
    kind: "automatic" | "pool" | "ip",
    state = "include",
  ) {
    const policy = randomUUID();
    await client.query(
      `INSERT INTO "RoutingPolicy" (id, "publisherId", scope, "newsletterId", "replaceInherited", "maxTruckAttempts", "updatedBy")
       VALUES ($1, $2, 'newsletter', $3, true, 1, 'test')`,
      [policy, seeded.publisher, newsletterId],
    );
    const lane = {
      automatic: { key: "automatic", pool: null, ip: null },
      pool: { key: `pool:${seeded.pool}`, pool: seeded.pool, ip: null },
      ip: { key: `ip:${seeded.ip}`, pool: null, ip: seeded.ip },
    }[kind];
    await client.query(
      `INSERT INTO "RoutingEntry" ("policyId", "accountId", "laneKey", "laneMode", "poolId", "ipId", tier, weight, state)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 1, $7)`,
      [policy, seeded.account, lane.key, kind, lane.pool, lane.ip, state],
    );
  }

  it("refuses a default with no equivalent routing entry and changes nothing", async () => {
    const client = await scratch();
    try {
      const seeded = await seed(client, ["automatic", "pool"]);
      await route(client, seeded, seeded.newsletters[0]!.id, "automatic");
      await expect(runTarget(client)).rejects.toThrow(
        /Newsletter default cutover refused: 1 default/,
      );
      expect(await defaultsTable(client)).toBe('"NewsletterDefault"');
      const rows = await client.query(
        `SELECT count(*)::int AS rows FROM "NewsletterDefault"`,
      );
      expect(rows.rows[0]).toMatchObject({ rows: 2 });
    } finally {
      await client.end();
    }
  });

  it.each([
    ["a different lane", "ip", "pool", "include"],
    ["an excluded entry", "automatic", "automatic", "exclude"],
  ] as const)(
    "refuses a default whose routing entry is %s",
    async (_name, entry, kind, state) => {
      const client = await scratch();
      try {
        const seeded = await seed(client, [kind]);
        await route(client, seeded, seeded.newsletters[0]!.id, entry, state);
        await expect(runTarget(client)).rejects.toThrow(
          /Newsletter default cutover refused: 1 default/,
        );
        expect(await defaultsTable(client)).toBe('"NewsletterDefault"');
      } finally {
        await client.end();
      }
    },
  );

  it("refuses a default whose policy belongs to another newsletter", async () => {
    const client = await scratch();
    try {
      const seeded = await seed(client, ["automatic", "automatic"]);
      await route(client, seeded, seeded.newsletters[0]!.id, "automatic");
      await expect(runTarget(client)).rejects.toThrow(
        /Newsletter default cutover refused: 1 default/,
      );
      expect(await defaultsTable(client)).toBe('"NewsletterDefault"');
    } finally {
      await client.end();
    }
  });

  it("drops the table when every default is migrated and keeps the routing policies", async () => {
    const client = await scratch();
    try {
      const seeded = await seed(client, ["automatic", "pool", "ip", "none"]);
      for (const { id, kind } of seeded.newsletters)
        if (kind !== "none") await route(client, seeded, id, kind);
      await runTarget(client);
      expect(await defaultsTable(client)).toBeNull();
      const policies = await client.query(
        `SELECT count(*)::int AS rows FROM "RoutingPolicy"`,
      );
      expect(policies.rows[0]).toMatchObject({ rows: 3 });
      const entries = await client.query(
        `SELECT count(*)::int AS rows FROM "RoutingEntry"`,
      );
      expect(entries.rows[0]).toMatchObject({ rows: 3 });
    } finally {
      await client.end();
    }
  });

  it("drops an empty table", async () => {
    const client = await scratch();
    try {
      await runTarget(client);
      expect(await defaultsTable(client)).toBeNull();
    } finally {
      await client.end();
    }
  });
});
