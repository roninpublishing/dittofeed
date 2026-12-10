/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-member-access */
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
const TARGET = "0031_click_tracking";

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

describe("click tracking migration", () => {
  const template = `dittofeed_click_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "click-migration-"));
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
    const name = `dittofeed_click_${randomUUID().replace(/-/g, "")}`;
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

  async function workspace(client: Client, name: string) {
    const id = randomUUID();
    await client.query(`INSERT INTO "Workspace" (id, name) VALUES ($1, $2)`, [
      id,
      name,
    ]);
    return id;
  }

  async function publication(client: Client) {
    const owner = await workspace(client, "click-publisher");
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      owner,
    ]);
    const child = await workspace(client, "click-newsletter");
    await client.query(
      `INSERT INTO "Newsletter" ("workspaceId", "publisherId", slug) VALUES ($1, $2, 'click')`,
      [child, owner],
    );
    return { owner, child };
  }

  it("leaves existing publishers and newsletters without a click setting", async () => {
    const client = await scratch();
    try {
      const { owner, child } = await publication(client);
      await runTarget(client);
      const parent = await client.query(
        `SELECT "clickTracking" FROM "Publisher" WHERE "workspaceId" = $1`,
        [owner],
      );
      const newsletter = await client.query(
        `SELECT "clickTracking" FROM "Newsletter" WHERE "workspaceId" = $1`,
        [child],
      );
      expect(parent.rows).toEqual([{ clickTracking: null }]);
      expect(newsletter.rows).toEqual([{ clickTracking: null }]);
    } finally {
      await client.end();
    }
  });

  it("accepts only known modes", async () => {
    const client = await scratch();
    try {
      const { owner, child } = await publication(client);
      await runTarget(client);
      for (const [table, id] of [
        ["Publisher", owner],
        ["Newsletter", child],
      ] as const) {
        const attempt = (value: string | null) =>
          client.query(
            `UPDATE "${table}" SET "clickTracking" = $2 WHERE "workspaceId" = $1`,
            [id, value],
          );
        await expect(attempt("provider")).resolves.toBeDefined();
        await expect(attempt("off")).resolves.toBeDefined();
        await expect(attempt(null)).resolves.toBeDefined();
        await expect(attempt("owned")).rejects.toThrow(
          new RegExp(`${table}_clickTracking_check`),
        );
      }
    } finally {
      await client.end();
    }
  });
});
