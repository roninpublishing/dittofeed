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
const TARGET = "0027_truck_health";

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

describe("truck health migration", () => {
  const template = `dittofeed_truck_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "truck-migration-"));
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
    const name = `dittofeed_truck_${randomUUID().replace(/-/g, "")}`;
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

  it("makes every account active, seeds readiness from the stored connection status and keeps the new constraints", async () => {
    const client = await scratch();
    try {
      const publisher = randomUUID();
      const [ready, broken, bare] = [randomUUID(), randomUUID(), randomUUID()];
      await client.query(
        `INSERT INTO "Workspace" (id, name) VALUES ($1, 'truck-publisher')`,
        [publisher],
      );
      await client.query(
        `INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`,
        [publisher],
      );
      await client.query(
        `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $4, 'ready'), ($2, $4, 'broken'), ($3, $4, 'bare')`,
        [ready, broken, bare, publisher],
      );
      await client.query(
        `INSERT INTO "SendingConnection" (id, "publisherId", "accountId", username, "administrativeEmail", status, provisioning)
         VALUES ($1, $3, $4, 'u-ready', 'a@example.com', 'ready', '{}'::jsonb),
                ($2, $3, $5, 'u-broken', 'a@example.com', 'error', $6::jsonb)`,
        [
          randomUUID(),
          randomUUID(),
          publisher,
          ready,
          broken,
          JSON.stringify({ findings: ["signed_webhook_not_ready"] }),
        ],
      );
      await runTarget(client);

      const accounts = await client.query(
        `SELECT id, "operatorState", "pausedByFleet", "stateChangedAt" FROM "PublisherSendgridAccount" WHERE "publisherId" = $1`,
        [publisher],
      );
      expect(accounts.rows).toHaveLength(3);
      for (const row of accounts.rows) {
        expect(row).toMatchObject({
          operatorState: "active",
          pausedByFleet: false,
          stateChangedAt: null,
        });
      }
      const health = await client.query(
        `SELECT "accountId", "scopeKind", "scopeKey", state, "deferUntil", "consecutiveFaults", readiness
         FROM "SendingTruckHealth" ORDER BY "accountId"`,
      );
      const byAccount = new Map(
        health.rows.map((row: { accountId: string }) => [row.accountId, row]),
      );
      expect(health.rows).toHaveLength(2);
      expect(byAccount.get(ready)).toMatchObject({
        scopeKind: "account",
        scopeKey: "",
        state: "ok",
        deferUntil: null,
        consecutiveFaults: 0,
        readiness: { ready: true, findings: [], source: "migration" },
      });
      expect(byAccount.get(broken)).toMatchObject({
        readiness: {
          ready: false,
          findings: ["signed_webhook_not_ready"],
          source: "migration",
        },
      });
      expect(byAccount.has(bare)).toBe(false);

      await expect(
        client.query(
          `UPDATE "PublisherSendgridAccount" SET "operatorState" = 'gone' WHERE id = $1`,
          [ready],
        ),
      ).rejects.toThrow(/operatorState_check/);
      await expect(
        client.query(
          `INSERT INTO "SendingTruckHealth" ("accountId", "scopeKind", "scopeKey") VALUES ($1, 'account', 'example.com')`,
          [bare],
        ),
      ).rejects.toThrow(/account_scope_check/);
      await expect(
        client.query(
          `INSERT INTO "SendingTruckHealth" ("accountId", "scopeKind", "scopeKey", state) VALUES ($1, 'domain', 'example.com', 'broken')`,
          [bare],
        ),
      ).rejects.toThrow(/state_check/);
      await client.query(
        `INSERT INTO "SendingTruckHealth" ("accountId", "scopeKind", "scopeKey") VALUES ($1, 'domain', 'example.com')`,
        [bare],
      );
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'RoutingPolicy' AND column_name = 'breaker'`,
      );
      expect(column.rows).toHaveLength(1);
    } finally {
      await client.end();
    }
  });
});
