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
const TARGET = "0028_capacity_scopes";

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

describe("capacity scopes migration", () => {
  const template = `dittofeed_scope_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "scope-migration-"));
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
    const name = `dittofeed_scope_${randomUUID().replace(/-/g, "")}`;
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

  it("creates no policy for an existing account, defaults new ones to paused and keeps the constraints", async () => {
    const client = await scratch();
    try {
      const publisher = randomUUID();
      const account = randomUUID();
      await client.query(
        `INSERT INTO "Workspace" (id, name) VALUES ($1, 'scope-publisher')`,
        [publisher],
      );
      await client.query(
        `INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`,
        [publisher],
      );
      await client.query(
        `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $2, 'existing')`,
        [account, publisher],
      );
      await runTarget(client);

      const policies = await client.query(`SELECT 1 FROM "SendingScopePolicy"`);
      expect(policies.rows).toHaveLength(0);
      const budgets = await client.query(`SELECT 1 FROM "SendingScopeBudget"`);
      expect(budgets.rows).toHaveLength(0);

      await client.query(
        `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", "hourlyLimit", "dailyLimit") VALUES ($1, 'account', '', 5, 50)`,
        [account],
      );
      const created = await client.query(
        `SELECT status, "warmupSchedule", "warmupStartedAt" FROM "SendingScopePolicy" WHERE "accountId" = $1`,
        [account],
      );
      expect(created.rows[0]).toMatchObject({
        status: "paused",
        warmupSchedule: [],
        warmupStartedAt: null,
      });

      const rejected: [string, string[]][] = [
        [
          `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", "hourlyLimit", "dailyLimit") VALUES ($1, 'pool', '', 1, 1)`,
          ["scopeKind_check", "scopeKey_check"],
        ],
        [
          `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", "hourlyLimit", "dailyLimit") VALUES ($1, 'domain', '', 1, 1)`,
          ["scopeKey_check"],
        ],
        [
          `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", "hourlyLimit", "dailyLimit") VALUES ($1, 'account', 'example.com', 1, 1)`,
          ["scopeKey_check"],
        ],
        [
          `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", status, "hourlyLimit", "dailyLimit") VALUES ($1, 'domain', 'example.com', 'open', 1, 1)`,
          ["status_check"],
        ],
        [
          `INSERT INTO "SendingScopePolicy" ("accountId", "scopeKind", "scopeKey", "hourlyLimit", "dailyLimit") VALUES ($1, 'domain', 'example.com', -1, 1)`,
          ["limits_check"],
        ],
        [
          `INSERT INTO "SendingScopeBudget" ("accountId", "scopeKind", "scopeKey", "windowStart", "windowSeconds") VALUES ($1, 'account', '', now(), 60)`,
          ["windowSeconds_check"],
        ],
        [
          `INSERT INTO "SendingScopeBudget" ("accountId", "scopeKind", "scopeKey", "windowStart", "windowSeconds") VALUES ($1, 'domain', 'example.com', now(), 3600)`,
          ["policy_fk"],
        ],
      ];
      for (const [statement, patterns] of rejected) {
        await expect(client.query(statement, [account])).rejects.toThrow(
          new RegExp(patterns.join("|")),
        );
      }
      await client.query(
        `INSERT INTO "SendingScopeBudget" ("accountId", "scopeKind", "scopeKey", "windowStart", "windowSeconds", reserved) VALUES ($1, 'account', '', now(), 3600, 2)`,
        [account],
      );
      // budgets follow their policy
      await client.query(
        `DELETE FROM "SendingScopePolicy" WHERE "accountId" = $1`,
        [account],
      );
      expect(
        (await client.query(`SELECT 1 FROM "SendingScopeBudget"`)).rows,
      ).toHaveLength(0);
    } finally {
      await client.end();
    }
  });
});
