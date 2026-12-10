/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access */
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
const TARGET = "0030_provider_settings";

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

describe("provider settings migration", () => {
  const template = `dittofeed_pset_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "pset-migration-"));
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
    const name = `dittofeed_pset_${randomUUID().replace(/-/g, "")}`;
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
      `INSERT INTO "Workspace" (id, name) VALUES ($1, 'pset-publisher')`,
      [id],
    );
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      id,
    ]);
    return id;
  }

  async function account(
    client: Client,
    owner: string,
    columns: string,
    values: unknown[] = [],
  ) {
    const id = randomUUID();
    await client.query(
      `INSERT INTO "PublisherSendgridAccount" (id, "publisherId", name${columns ? `, ${columns}` : ""}) VALUES ($1, $2, 'account'${values.map((_, index) => `, $${index + 3}`).join("")})`,
      [id, owner, ...values],
    );
    return id;
  }

  it("marks enabled accounts legacy, leaves disabled ones without a source and defaults the rest", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      const enabled = await account(client, owner, `"allowProviderWrites"`, [
        true,
      ]);
      const disabled = await account(client, owner, "");
      await runTarget(client);
      const rows = await client.query(
        `SELECT id, "allowProviderWrites", "providerWritesSource", "webhookMode", "webhookSync" FROM "PublisherSendgridAccount"`,
      );
      expect(rows.rows.find((row) => row.id === enabled)).toMatchObject({
        allowProviderWrites: true,
        providerWritesSource: "legacy",
        webhookMode: "manual",
        webhookSync: null,
      });
      expect(rows.rows.find((row) => row.id === disabled)).toMatchObject({
        allowProviderWrites: false,
        providerWritesSource: null,
        webhookMode: "manual",
      });
      const settings = await client.query(
        `SELECT "managerProviderWrites" FROM "Publisher" WHERE "workspaceId" = $1`,
        [owner],
      );
      expect(settings.rows).toEqual([{ managerProviderWrites: true }]);
    } finally {
      await client.end();
    }
  });

  it("rejects a bad mode, a bad source, a source without writes and automatic mode without writes", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      const id = await account(client, owner, "");
      await runTarget(client);
      const attempt = (set: string) =>
        client.query(
          `UPDATE "PublisherSendgridAccount" SET ${set} WHERE id = $1`,
          [id],
        );
      await expect(
        attempt(`"webhookMode" = 'hybrid', "allowProviderWrites" = true`),
      ).rejects.toThrow(/webhookMode_check/);
      await expect(
        attempt(
          `"allowProviderWrites" = true, "providerWritesSource" = 'unknown'`,
        ),
      ).rejects.toThrow(/writesSource_check/);
      await expect(
        attempt(`"providerWritesSource" = 'operator'`),
      ).rejects.toThrow(/writesSource_enabled_check/);
      await expect(attempt(`"webhookMode" = 'automatic'`)).rejects.toThrow(
        /automatic_writes_check/,
      );
      await expect(
        attempt(
          `"webhookMode" = 'automatic', "allowProviderWrites" = true, "providerWritesSource" = 'webhook_mode'`,
        ),
      ).resolves.toBeDefined();
      await expect(
        attempt(`"allowProviderWrites" = false, "providerWritesSource" = NULL`),
      ).rejects.toThrow(/automatic_writes_check/);
    } finally {
      await client.end();
    }
  });

  it("keeps one registration per provider object, only for webhooks created here, and removes them with the account", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      const id = await account(client, owner, "");
      await runTarget(client);
      await client.query(
        `INSERT INTO "ProviderWebhookRegistration" ("accountId", "providerObjectId", "scopeKey") VALUES ($1, 'hook-1', 'news.example.com')`,
        [id],
      );
      await expect(
        client.query(
          `INSERT INTO "ProviderWebhookRegistration" ("accountId", "providerObjectId") VALUES ($1, 'hook-1')`,
          [id],
        ),
      ).rejects.toThrow(/object_unique/);
      await expect(
        client.query(
          `INSERT INTO "ProviderWebhookRegistration" ("accountId", "providerObjectId", "createdBy") VALUES ($1, 'hook-2', 'foreign')`,
          [id],
        ),
      ).rejects.toThrow(/createdBy_check/);
      await expect(
        client.query(
          `INSERT INTO "ProviderWebhookRegistration" ("accountId", "providerObjectId") VALUES ($1, 'hook-3')`,
          [randomUUID()],
        ),
      ).rejects.toThrow(/foreign key/);
      await client.query(
        `DELETE FROM "PublisherSendgridAccount" WHERE id = $1`,
        [id],
      );
      const left = await client.query(
        `SELECT 1 FROM "ProviderWebhookRegistration"`,
      );
      expect(left.rows).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
