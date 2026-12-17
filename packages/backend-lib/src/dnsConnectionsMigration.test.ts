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
const TARGET = "0033_dns_connections";
const CIPHER = JSON.stringify({ iv: "a", encryptedData: "b", authTag: "c" });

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

describe("dns connections migration", () => {
  const template = `dittofeed_dns_template_${randomUUID().replace(/-/g, "")}`;
  const scratchNames: string[] = [];
  let scratchFolder: string;
  let target: string[];

  beforeAll(async () => {
    scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "dns-migration-"));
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
    const name = `dittofeed_dns_${randomUUID().replace(/-/g, "")}`;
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
    await client.query(`INSERT INTO "Workspace" (id, name) VALUES ($1, $2)`, [
      id,
      `dns-publisher-${id}`,
    ]);
    await client.query(`INSERT INTO "Publisher" ("workspaceId") VALUES ($1)`, [
      id,
    ]);
    return id;
  }

  async function connection(
    client: Client,
    owner: string,
    name: string,
    extra = "",
    values: unknown[] = [],
  ) {
    const id = randomUUID();
    await client.query(
      `INSERT INTO "PublisherDnsConnection" (id, "publisherId", name, method, "encryptedCredential", last4, "connectedBy"${extra ? `, ${extra}` : ""})
       VALUES ($1, $2, $3, 'token', '${CIPHER}'::jsonb, 'abcd', 'member:test'${values.map((_, index) => `, $${index + 4}`).join("")})`,
      [id, owner, name, ...values],
    );
    return id;
  }

  it("creates empty tables with defaults and keeps every existing table untouched", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await runTarget(client);
      const id = await connection(client, owner, "main");
      const row = await client.query(
        `SELECT provider, status, "accountId", "accountName", revision, "expiresAt", "lastError" FROM "PublisherDnsConnection" WHERE id = $1`,
        [id],
      );
      expect(row.rows).toEqual([
        {
          provider: "cloudflare",
          status: "active",
          accountId: null,
          accountName: null,
          revision: 1,
          expiresAt: null,
          lastError: null,
        },
      ]);
      const tables = await client.query(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('PublisherDnsConnection','PublisherDnsOauthFlow','PublisherDnsRecord')`,
      );
      expect(tables.rows).toEqual([{ n: 3 }]);
    } finally {
      await client.end();
    }
  });

  it("enforces names, enums, last four characters, the oauth-only refresh fields and the account pair", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await runTarget(client);
      await connection(client, owner, "main");
      await expect(connection(client, owner, "main")).rejects.toThrow(
        /name_unique/,
      );
      const other = await publisher(client);
      await expect(connection(client, other, "main")).resolves.toBeDefined();
      await expect(
        connection(client, owner, "bad-status", `status`, ["broken"]),
      ).rejects.toThrow(/status_check/);
      await expect(
        connection(client, owner, "bad-provider", `provider`, ["route53"]),
      ).rejects.toThrow(/provider_check/);
      await expect(
        client.query(
          `INSERT INTO "PublisherDnsConnection" ("publisherId", name, method, "encryptedCredential", last4, "connectedBy")
           VALUES ($1, 'bad-method', 'cookie', '${CIPHER}'::jsonb, 'abcd', 'x')`,
          [owner],
        ),
      ).rejects.toThrow(/method_check/);
      await expect(
        connection(client, owner, "bad-last4", `last4`, ["abc"]),
      ).rejects.toThrow(/duplicate column|last4/);
      await expect(
        client.query(
          `INSERT INTO "PublisherDnsConnection" ("publisherId", name, method, "encryptedCredential", last4, "connectedBy")
           VALUES ($1, 'short', 'token', '${CIPHER}'::jsonb, 'abc', 'x')`,
          [owner],
        ),
      ).rejects.toThrow(/last4_check/);
      await expect(
        connection(
          client,
          owner,
          "token-refresh",
          `"encryptedRefreshCredential"`,
          [CIPHER],
        ),
      ).rejects.toThrow(/token_refresh_check/);
      await expect(
        connection(client, owner, "token-expiry", `"expiresAt"`, [new Date()]),
      ).rejects.toThrow(/token_refresh_check/);
      await expect(
        client.query(
          `INSERT INTO "PublisherDnsConnection" ("publisherId", name, method, "encryptedCredential", "encryptedRefreshCredential", last4, "connectedBy", "expiresAt")
           VALUES ($1, 'oauth', 'oauth', '${CIPHER}'::jsonb, '${CIPHER}'::jsonb, 'abcd', 'x', now())`,
          [owner],
        ),
      ).resolves.toBeDefined();
      await expect(
        connection(client, owner, "half-account", `"accountId"`, [
          "a".repeat(32),
        ]),
      ).rejects.toThrow(/account_check/);
      await expect(
        connection(
          client,
          owner,
          "full-account",
          `"accountId", "accountName"`,
          ["a".repeat(32), "Acct"],
        ),
      ).resolves.toBeDefined();
    } finally {
      await client.end();
    }
  });

  it("keeps single-use flows with a target and removes them with the connection", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await runTarget(client);
      const id = await connection(client, owner, "main");
      const flow = (
        state: string,
        connectionId: string | null,
        name: string | null,
      ) =>
        client.query(
          `INSERT INTO "PublisherDnsOauthFlow" ("publisherId", "connectionId", name, "stateHash", "encryptedVerifier", "returnTo", "createdBy", "expiresAt")
           VALUES ($1, $2, $3, $4, '${CIPHER}'::jsonb, '/dashboard/workspace/domains', 'member:test', now() + interval '10 minutes')`,
          [owner, connectionId, name, state],
        );
      await flow("s1", id, null);
      await flow("s2", null, "new one");
      await expect(flow("s1", null, "again")).rejects.toThrow(
        /stateHash_unique/,
      );
      await expect(flow("s3", null, null)).rejects.toThrow(/target_check/);
      await expect(flow("s4", randomUUID(), null)).rejects.toThrow(
        /foreign key/,
      );
      await client.query(`DELETE FROM "PublisherDnsConnection" WHERE id = $1`, [
        id,
      ]);
      const left = await client.query(
        `SELECT "stateHash" FROM "PublisherDnsOauthFlow"`,
      );
      expect(left.rows).toEqual([{ stateHash: "s2" }]);
    } finally {
      await client.end();
    }
  });

  it("keeps created records after a disconnect, one per provider object, and removes everything with the publisher", async () => {
    const client = await scratch();
    try {
      const owner = await publisher(client);
      await runTarget(client);
      const id = await connection(client, owner, "main");
      const record = (
        providerId: string,
        type = "CNAME",
        connectionId: string | null = id,
      ) =>
        client.query(
          `INSERT INTO "PublisherDnsRecord" ("publisherId", "connectionId", "connectionName", "zoneId", "zoneName", "providerRecordId", type, name, content, purpose, "planHash", "createdBy")
           VALUES ($1, $2, 'main', 'zone-1', 'example.com', $3, $4, 'dt.example.com', 'dt.target.example', 'cname', 'hash', 'member:test')`,
          [owner, connectionId, providerId, type],
        );
      await record("rec-1");
      await expect(record("rec-1")).rejects.toThrow(/object_unique/);
      await expect(record("rec-2", "MX")).rejects.toThrow(/type_check/);
      await expect(record("rec-3", "TXT", randomUUID())).rejects.toThrow(
        /foreign key/,
      );
      await client.query(`DELETE FROM "PublisherDnsConnection" WHERE id = $1`, [
        id,
      ]);
      const kept = await client.query(
        `SELECT "connectionId", "connectionName" FROM "PublisherDnsRecord"`,
      );
      expect(kept.rows).toEqual([
        { connectionId: null, connectionName: "main" },
      ]);
      await connection(client, owner, "second");
      await client.query(`DELETE FROM "Workspace" WHERE id = $1`, [owner]);
      for (const table of [
        "PublisherDnsConnection",
        "PublisherDnsOauthFlow",
        "PublisherDnsRecord",
      ]) {
        const gone = await client.query(`SELECT 1 FROM "${table}"`);
        expect(gone.rows).toEqual([]);
      }
    } finally {
      await client.end();
    }
  });
});
