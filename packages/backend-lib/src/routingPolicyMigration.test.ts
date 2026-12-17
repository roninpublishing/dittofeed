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
const TARGET = "0026_routing_policy";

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

type Kind =
  | "automatic"
  | "pool"
  | "ip"
  | "none"
  | "foreign-account"
  | "foreign-pool";

describe("routing policy migration", () => {
  const template = `dittofeed_routing_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(
      path.join(os.tmpdir(), "routing-migration-"),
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
    const name = `dittofeed_routing_${randomUUID().replace(/-/g, "")}`;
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

  async function seed(client: Client, kinds: Kind[]) {
    const publisher = randomUUID();
    const other = randomUUID();
    const account = randomUUID();
    const foreign = randomUUID();
    const ip = randomUUID();
    const pool = randomUUID();
    const foreignPool = randomUUID();
    await client.query(
      `INSERT INTO "Workspace" (id, name) VALUES ($1, 'routing-publisher'), ($2, 'routing-other')`,
      [publisher, other],
    );
    await client.query(
      `INSERT INTO "Publisher" ("workspaceId") VALUES ($1), ($2)`,
      [publisher, other],
    );
    await client.query(
      `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $3, 'own account'), ($2, $4, 'foreign account')`,
      [account, foreign, publisher, other],
    );
    await client.query(
      `INSERT INTO "SendingIp" (id, "publisherId", "accountId", address, "hourlyLimit", "dailyLimit")
       VALUES ($1, $2, $3, '192.0.2.88', 1, 1)`,
      [ip, publisher, account],
    );
    await client.query(
      `INSERT INTO "SendingPool" (id, "publisherId", "accountId", name, "providerPoolName")
       VALUES ($1, $3, $4, 'own pool', 'own'), ($2, $5, $6, 'foreign pool', 'foreign')`,
      [pool, foreignPool, publisher, account, other, foreign],
    );
    const selections: Record<Kind, unknown> = {
      automatic: { accountId: account, mode: "automatic" },
      pool: { accountId: account, mode: "pool", poolId: pool },
      ip: { accountId: account, mode: "ip", ipId: ip },
      none: null,
      "foreign-account": { accountId: foreign, mode: "automatic" },
      "foreign-pool": { accountId: account, mode: "pool", poolId: foreignPool },
    };
    const newsletters: { id: string; kind: Kind }[] = [];
    for (const kind of kinds) {
      const id = randomUUID();
      newsletters.push({ id, kind });
      await client.query(`INSERT INTO "Workspace" (id, name) VALUES ($1, $2)`, [
        id,
        `routing-newsletter-${kind}`,
      ]);
      await client.query(
        `INSERT INTO "Newsletter" ("workspaceId", "publisherId", "slug") VALUES ($1, $2, $3)`,
        [id, publisher, `routing-${id}`],
      );
      await client.query(
        `INSERT INTO "NewsletterDefault" ("newsletterId", "selection") VALUES ($1, $2::jsonb)`,
        [id, JSON.stringify(selections[kind])],
      );
    }
    return { publisher, account, ip, pool, newsletters, selections };
  }

  it("turns each default into a single-entry newsletter policy that routes the same way, and audits it", async () => {
    const client = await scratch();
    try {
      const seeded = await seed(client, ["automatic", "pool", "ip", "none"]);
      await runTarget(client);

      const policies = await client.query(
        `SELECT p."newsletterId", p.scope, p.revision, p."replaceInherited", p."maxTruckAttempts", p.stickiness,
           e."accountId", e."laneKey", e."laneMode", e."poolId", e."ipId", e.tier, e.weight, e.state
         FROM "RoutingPolicy" p LEFT JOIN "RoutingEntry" e ON e."policyId" = p.id`,
      );
      expect(policies.rows).toHaveLength(3);
      const byNewsletter = new Map(
        policies.rows.map((row: { newsletterId: string }) => [
          row.newsletterId,
          row,
        ]),
      );
      const [automatic, pool, ip, none] = seeded.newsletters;
      expect(byNewsletter.has(none!.id)).toBe(false);
      for (const { id } of [automatic!, pool!, ip!])
        expect(byNewsletter.get(id)).toMatchObject({
          scope: "newsletter",
          revision: 1,
          replaceInherited: true,
          maxTruckAttempts: 1,
          stickiness: null,
          accountId: seeded.account,
          tier: 0,
          weight: 1,
          state: "include",
        });
      expect(byNewsletter.get(automatic!.id)).toMatchObject({
        laneKey: "automatic",
        laneMode: "automatic",
        poolId: null,
        ipId: null,
      });
      expect(byNewsletter.get(pool!.id)).toMatchObject({
        laneKey: `pool:${seeded.pool}`,
        laneMode: "pool",
        poolId: seeded.pool,
        ipId: null,
      });
      expect(byNewsletter.get(ip!.id)).toMatchObject({
        laneKey: `ip:${seeded.ip}`,
        laneMode: "ip",
        poolId: null,
        ipId: seeded.ip,
      });

      const publisherLevel = await client.query(
        `SELECT 1 FROM "RoutingPolicy" WHERE scope = 'publisher'`,
      );
      expect(publisherLevel.rows).toEqual([]);
      const audit = await client.query(
        `SELECT actor, action, "targetType", "newsletterId", previous FROM "PublisherAuditEvent" WHERE action = 'routing.migrate_default'`,
      );
      expect(audit.rows).toHaveLength(3);
      expect(audit.rows[0]).toMatchObject({
        actor: "migration",
        targetType: "newsletter_routing_policy",
      });
      const defaults = await client.query(
        `SELECT count(*)::int AS rows FROM "NewsletterDefault"`,
      );
      expect(defaults.rows[0]).toMatchObject({ rows: 4 });

      const fairness = await client.query(
        `SELECT "fairnessEnabled", "fairnessShare", "fairnessPriority" FROM "Publisher" WHERE "workspaceId" = $1`,
        [seeded.publisher],
      );
      expect(fairness.rows[0]).toMatchObject({
        fairnessEnabled: false,
        fairnessShare: 100,
        fairnessPriority: 50,
      });
      await expect(
        client.query(
          `UPDATE "RoutingEntry" SET "laneKey" = 'automatic' WHERE "laneMode" = 'pool'`,
        ),
      ).rejects.toThrow();
    } finally {
      await client.end();
    }
  });

  it.each([["foreign-account"], ["foreign-pool"]] as const)(
    "refuses a %s default and changes nothing",
    async (kind) => {
      const client = await scratch();
      try {
        await seed(client, ["automatic", kind]);
        await expect(runTarget(client)).rejects.toThrow(
          /Routing cutover refused: 1 newsletter default/,
        );
        const tables = await client.query(
          `SELECT to_regclass('"RoutingPolicy"') AS policy, to_regclass('"NewsletterCapacityUsage"') AS usage`,
        );
        expect(tables.rows[0]).toMatchObject({ policy: null, usage: null });
        const columns = await client.query(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'Publisher' AND column_name = 'fairnessEnabled'`,
        );
        expect(columns.rows).toEqual([]);
      } finally {
        await client.end();
      }
    },
  );
});
