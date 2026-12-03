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
const TARGET = "0025_send_attempt_ledger";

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

describe("attempt ledger migration", () => {
  const template = `dittofeed_ledger_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    // every migration before the ledger
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-migration-"));
    fs.cpSync(FOLDER, scratchFolder, { recursive: true });
    const journalPath = path.join(scratchFolder, "meta", "_journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    journal.entries = journal.entries.filter((entry) => entry.tag !== TARGET);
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
    const name = `dittofeed_ledger_${randomUUID().replace(/-/g, "")}`;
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
        // eslint-disable-next-line no-await-in-loop
        await client.query(statement);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  async function seed(client: Client, states: [string, number][]) {
    const publisher = randomUUID();
    const newsletter = randomUUID();
    const account = randomUUID();
    const connection = randomUUID();
    const selection = JSON.stringify({ accountId: account, mode: "automatic" });
    await client.query(
      `INSERT INTO "Workspace" (id, name) VALUES ($1, 'ledger-publisher'), ($2, 'ledger-newsletter')`,
      [publisher, newsletter],
    );
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      publisher,
    ]);
    await client.query(
      `INSERT INTO "Newsletter" ("workspaceId", "publisherId", "slug") VALUES ($1, $2, 'ledger')`,
      [newsletter, publisher],
    );
    await client.query(
      `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $2, 'ledger account')`,
      [account, publisher],
    );
    await client.query(
      `INSERT INTO "SendingConnection" (id, "publisherId", "accountId", username, "administrativeEmail", "senderDomains", "webhookKeys", status)
       VALUES ($1, $2, $3, 'ledger-subuser', 'admin@example.com', '{}', '[]'::jsonb, 'ready')`,
      [connection, publisher, account],
    );
    const ip = randomUUID();
    await client.query(
      `INSERT INTO "SendingIp" (id, "publisherId", "accountId", address, "hourlyLimit", "dailyLimit")
       VALUES ($1, $2, $3, '192.0.2.77', 1, 1)`,
      [ip, publisher, account],
    );
    const ids: string[] = [];
    for (const [state, attempts] of states) {
      const id = randomUUID();
      ids.push(id);
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO "NewsletterSend" (id, "publisherId", "accountId", "accountRevision", selection, "candidateIpIds", "workspaceId",
           "connectionId", "connectionRevision", "logicalMessageId", "userId", "mailboxHash", "payloadHash", state, attempts, "providerMessageId")
         VALUES ($1, $2, $3, 4, $4::jsonb, $11::jsonb, $5, $6, 7, $7, 'user', 'hash', 'payload', $8, $9, $10)`,
        [
          id,
          publisher,
          account,
          selection,
          newsletter,
          connection,
          randomUUID(),
          state,
          attempts,
          state === "accepted" ? "provider-message" : null,
          JSON.stringify([ip]),
        ],
      );
    }
    return {
      ids,
      publisher,
      ip,
      account,
      connection,
      selection: JSON.parse(selection) as Record<string, unknown>,
    };
  }

  it("backfills pins and one attempt per attempted send, then lets a send be unrouted", async () => {
    const client = await scratch();
    try {
      const seeded = await seed(client, [
        ["queued", 0],
        ["queued", 2],
        ["accepted", 1],
        ["unknown", 1],
        ["rejected", 1],
        ["suppressed", 1],
      ]);
      await runTarget(client);

      const sends = await client.query(
        `SELECT id, state, "routingOverride", "accountId" FROM "NewsletterSend"`,
      );
      const byId = new Map(
        sends.rows.map((row: { id: string }) => [row.id, row]),
      );
      for (const id of [seeded.ids[0]!, seeded.ids[1]!]) {
        expect(byId.get(id)).toMatchObject({
          routingOverride: { pin: seeded.selection },
          accountId: seeded.account,
        });
      }
      for (const id of seeded.ids.slice(2))
        expect(byId.get(id)).toMatchObject({ routingOverride: null });

      const attempts = await client.query(
        `SELECT "sendId", "attemptNo", state, "providerMessageId", "accountId", "connectionId", "accountRevision",
           "connectionRevision", provider, lane, "candidateIpIds", reservation, "endedAt" IS NOT NULL AS ended
         FROM "NewsletterSendAttempt" ORDER BY "attemptNo", state`,
      );
      expect(
        attempts.rows.map(
          (row: { sendId: string; attemptNo: number; state: string }) => [
            seeded.ids.indexOf(row.sendId),
            row.attemptNo,
            row.state,
          ],
        ),
      ).toEqual([
        [2, 1, "accepted"],
        [4, 1, "rejected"],
        [5, 1, "released"],
        [3, 1, "unknown"],
        [1, 2, "released"],
      ]);
      expect(
        attempts.rows.find(
          (row: { state: string }) => row.state === "accepted",
        ),
      ).toMatchObject({
        providerMessageId: "provider-message",
        accountId: seeded.account,
        connectionId: seeded.connection,
        accountRevision: 4,
        connectionRevision: 7,
        provider: "SendGrid",
        lane: seeded.selection,
        candidateIpIds: [seeded.ip],
        reservation: [],
        ended: true,
      });

      const unroute = `UPDATE "NewsletterSend" SET "accountId" = NULL, "accountRevision" = NULL, selection = NULL,
        "candidateIpIds" = NULL, "connectionId" = NULL, "connectionRevision" = NULL WHERE id = $1`;
      await client.query(unroute, [seeded.ids[0]]);
      await expect(
        client.query(
          `UPDATE "NewsletterSend" SET "accountId" = NULL WHERE id = $1`,
          [seeded.ids[1]],
        ),
      ).rejects.toThrow();
      await expect(
        client.query(
          `UPDATE "NewsletterSend" SET state = 'submitting' WHERE id = $1`,
          [seeded.ids[0]],
        ),
      ).rejects.toThrow();
      // an account of another publisher is still refused
      const foreign = randomUUID();
      await expect(
        client.query(
          `UPDATE "NewsletterSend" SET "accountId" = $2 WHERE id = $1`,
          [seeded.ids[1], foreign],
        ),
      ).rejects.toThrow();
    } finally {
      await client.end();
    }
  });

  it("refuses while a send is submitting and changes nothing", async () => {
    const client = await scratch();
    try {
      await seed(client, [
        ["queued", 0],
        ["submitting", 1],
      ]);
      await expect(runTarget(client)).rejects.toThrow(/no submitting sends/);
      const table = await client.query(
        `SELECT to_regclass('"NewsletterSendAttempt"') AS name`,
      );
      expect(table.rows[0]).toMatchObject({ name: null });
      const columns = await client.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'NewsletterSend' AND column_name = 'routingOverride'`,
      );
      expect(columns.rows).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
