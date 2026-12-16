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
const TARGET = "0029_telnyx_provider";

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

describe("telnyx provider migration", () => {
  const template = `dittofeed_telnyx_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "telnyx-migration-"));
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
    const name = `dittofeed_telnyx_${randomUUID().replace(/-/g, "")}`;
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

  async function publisher(client: Client) {
    const id = randomUUID();
    await client.query(
      `INSERT INTO "Workspace" (id, name) VALUES ($1, 'telnyx-publisher')`,
      [id],
    );
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      id,
    ]);
    return id;
  }

  it("keeps SendGrid accounts with an empty provider config and allows Telnyx but nothing else", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await client.query(
        `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name) VALUES ($1, $2, 'existing')`,
        [randomUUID(), owner],
      );
      await runTarget(client);
      const existing = await client.query(
        `SELECT provider, "providerConfig" FROM "PublisherSendgridAccount"`,
      );
      expect(existing.rows).toEqual([
        { provider: "SendGrid", providerConfig: {} },
      ]);
      await client.query(
        `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name, provider, "providerConfig") VALUES ($1, $2, 'telnyx', 'Telnyx', '{"sandboxMode": true}')`,
        [randomUUID(), owner],
      );
      await expect(
        client.query(
          `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name, provider) VALUES ($1, $2, 'other', 'Mailgun')`,
          [randomUUID(), owner],
        ),
      ).rejects.toThrow(/provider_check/);
    } finally {
      await client.end();
    }
  });

  it("refuses an unsupported provider value and changes nothing", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await client.query(
        `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name, provider) VALUES ($1, $2, 'legacy', 'Mailgun')`,
        [randomUUID(), owner],
      );
      await expect(runTarget(client)).rejects.toThrow(
        /requires every account provider/,
      );
      const columns = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'PublisherSendgridAccount' AND column_name = 'providerConfig'`,
      );
      expect(columns.rows).toHaveLength(0);
      const stored = await client.query(
        `SELECT provider FROM "PublisherSendgridAccount"`,
      );
      expect(stored.rows).toEqual([{ provider: "Mailgun" }]);
    } finally {
      await client.end();
    }
  });
});
