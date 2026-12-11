import { createHash } from "crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { stableJsonStringify } from "isomorphic-lib/src/equality";

import { db } from "../db";
import { dnsConnection, dnsCreatedRecord } from "../db/publisherSchema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import {
  authorizeProviderChange,
  ProviderChangeCaller,
} from "../providerChange";
import { recordPublisherAudit } from "../publisherAudit";
import {
  dnsFail,
  listDnsConnectionRows,
  loadDnsConnection,
  noteRejected,
  providerForConnection,
} from "./connections";
import {
  collectNeededRecords,
  DnsPurpose,
  DnsRecordSource,
  DnsTargetInput,
  NeededRecord,
} from "./sources";
import {
  buildSpf,
  countSpfLookups,
  isQuotedTxt,
  isSpf,
  mergeSpf,
  neededSpf,
  SPF_MAX_LOOKUPS,
  SPF_MAX_STRING,
  unquoteTxt,
} from "./spf";
import {
  DnsProvider,
  DnsRecord,
  DnsRecordInput,
  DnsRecordPatch,
  DnsZone,
} from "./types";

type ConnectionRow = typeof dnsConnection.$inferSelect;

export type PlanAction = "create" | "update" | "unchanged" | "blocked";

export interface PlanRecord {
  id: string;
  source: DnsRecordSource;
  purpose: DnsPurpose;
  type: "CNAME" | "TXT" | "MX";
  name: string;
  current: string | null;
  proposed: string | null;
  action: PlanAction;
  reason: string | null;
}

type Write =
  | { kind: "create"; input: DnsRecordInput }
  | { kind: "update"; recordId: string; patch: DnsRecordPatch };

interface PlannedRecord {
  record: PlanRecord;
  write?: Write;
}

type PlanStatus =
  | "ready"
  | "choose_connection"
  | "no_zone"
  | "no_connections"
  | "no_records";

export interface DnsPlanView {
  status: PlanStatus;
  target: DnsTargetInput;
  domain: string;
  connection: {
    id: string;
    name: string;
    accountId: string | null;
    accountName: string | null;
  } | null;
  candidates: {
    connectionId: string;
    name: string;
    accountName: string | null;
    zoneName: string;
  }[];
  skippedConnections: { connectionId: string; name: string; code: string }[];
  zone: { id: string; name: string } | null;
  records: PlanRecord[];
  warnings: string[];
  planHash: string | null;
}

interface BuiltPlan {
  view: DnsPlanView;
  writes: { record: PlanRecord; write: Write }[];
  provider: DnsProvider | null;
  connection: ConnectionRow | null;
  zone: DnsZone | null;
}

const sha = (value: unknown) =>
  createHash("sha256").update(stableJsonStringify(value)).digest("hex");

const withinZone = (name: string, zone: string) =>
  name === zone || name.endsWith(`.${zone}`);

const describe = (records: DnsRecord[]) =>
  records.length
    ? records
        .map((item) => `${item.type} ${unquoteTxt(item.content)}`)
        .join("; ")
    : null;

function recordId(item: NeededRecord): string {
  return item.purpose === "spf"
    ? `TXT:${item.name}:spf`
    : `${item.type}:${item.name}:${sha(item.value).slice(0, 12)}`;
}

function blocked(
  item: NeededRecord,
  reason: string,
  current: string | null,
): PlannedRecord {
  return {
    record: {
      id: recordId(item),
      source: item.source,
      purpose: item.purpose,
      type: item.type,
      name: item.name,
      current,
      proposed: item.value,
      action: "blocked",
      reason,
    },
  };
}

function planned(
  item: NeededRecord,
  action: PlanAction,
  current: string | null,
  proposed: string | null,
  write?: Write,
): PlannedRecord {
  return {
    record: {
      id: recordId(item),
      source: item.source,
      purpose: item.purpose,
      type: item.type,
      name: item.name,
      current,
      proposed,
      action,
      reason: null,
    },
    ...(write ? { write } : {}),
  };
}

async function evaluateSpf(
  items: NeededRecord[],
  existing: DnsRecord[],
  warnings: string[],
): Promise<PlannedRecord> {
  const first = [...items].sort((a, b) => a.source.localeCompare(b.source))[0];
  if (!first) throw new Error("spf group without records");
  const wanted = neededSpf(items.map((item) => item.value));
  const spfRecords = existing.filter(
    (item) => item.type === "TXT" && isSpf(unquoteTxt(item.content)),
  );
  const show = { ...first, value: buildSpf(wanted.mechanisms, wanted.all) };
  if (spfRecords.length > 1)
    return blocked(show, "multiple_spf_records", describe(spfRecords));
  const [current] = spfRecords;
  const currentText = current ? unquoteTxt(current.content) : null;
  const value = currentText
    ? mergeSpf(currentText, wanted.mechanisms)
    : { value: show.value, added: wanted.mechanisms };
  if (current && currentText && !value.added.length)
    return planned(show, "unchanged", currentText, currentText);
  const shown = { ...show, value: value.value };
  if (value.value.length > SPF_MAX_STRING)
    return blocked(shown, "spf_too_long", currentText);
  const lookups = await countSpfLookups(value.value);
  if (lookups.count > SPF_MAX_LOOKUPS)
    return blocked(shown, "spf_lookup_limit", currentText);
  if (!lookups.complete) warnings.push("spf_lookup_count_incomplete");
  if (current) {
    const content = isQuotedTxt(current.content)
      ? `"${value.value}"`
      : value.value;
    return planned(shown, "update", currentText, value.value, {
      kind: "update",
      recordId: current.id,
      patch: { content },
    });
  }
  return planned(shown, "create", null, value.value, {
    kind: "create",
    input: { type: "TXT", name: first.name, content: value.value },
  });
}

function evaluateOne(item: NeededRecord, existing: DnsRecord[]): PlannedRecord {
  if (item.type === "MX" || item.purpose === "dmarc")
    return blocked(
      item,
      "never_written",
      describe(existing.filter((row) => row.type === item.type)),
    );
  if (item.type === "CNAME") {
    const others = existing.filter((row) => row.type !== "CNAME");
    const cnames = existing.filter((row) => row.type === "CNAME");
    if (others.length || cnames.length > 1)
      return blocked(item, "type_conflict", describe(existing));
    const [cname] = cnames;
    if (!cname)
      return planned(item, "create", null, item.value, {
        kind: "create",
        input: { type: "CNAME", name: item.name, content: item.value },
      });
    const sameTarget =
      cname.content.toLowerCase().replace(/\.$/, "") === item.value;
    const current = cname.proxied
      ? `${cname.content} (proxied)`
      : cname.content;
    if (sameTarget && !cname.proxied)
      return planned(item, "unchanged", current, item.value);
    return planned(item, "update", current, item.value, {
      kind: "update",
      recordId: cname.id,
      patch: {
        ...(sameTarget ? {} : { content: item.value }),
        proxied: false,
      },
    });
  }
  // TXT
  if (existing.some((row) => row.type === "CNAME"))
    return blocked(item, "type_conflict", describe(existing));
  const texts = existing.filter((row) => row.type === "TXT");
  if (texts.some((row) => unquoteTxt(row.content) === item.value.trim()))
    return planned(item, "unchanged", item.value, item.value);
  if (item.purpose === "dkim") {
    const other = texts.find((row) =>
      /^v=DKIM1/i.test(unquoteTxt(row.content)),
    );
    if (other)
      return blocked(item, "dkim_value_differs", unquoteTxt(other.content));
  }
  return planned(item, "create", null, item.value, {
    kind: "create",
    input: { type: "TXT", name: item.name, content: item.value },
  });
}

// plan rows
async function evaluate(
  needed: NeededRecord[],
  zone: DnsZone,
  provider: DnsProvider,
  warnings: string[],
): Promise<PlannedRecord[]> {
  const unique = [
    ...new Map(
      needed.map((item) => [
        `${item.type}\u0000${item.name}\u0000${item.value}`,
        item,
      ]),
    ).values(),
  ];
  const names = [...new Set(unique.map((item) => item.name))].sort();
  const held = new Map<string, { records: DnsRecord[]; complete: boolean }>();
  for (const name of names) {
    if (!withinZone(name, zone.name)) continue;
    // eslint-disable-next-line no-await-in-loop
    held.set(name, await provider.listRecords(zone.id, { name }));
  }
  // internal conflicts
  const conflicting = new Set<string>();
  for (const name of names) {
    const group = unique.filter(
      (item) =>
        item.name === name && item.purpose !== "mx" && item.purpose !== "dmarc",
    );
    const cnames = group.filter((item) => item.type === "CNAME");
    if (
      cnames.length &&
      (group.length > cnames.length ||
        new Set(cnames.map((item) => item.value)).size > 1)
    )
      conflicting.add(name);
  }
  const rows: PlannedRecord[] = [];
  const spfByName = new Map<string, NeededRecord[]>();
  for (const item of unique) {
    const state = held.get(item.name);
    if (!state) {
      rows.push(blocked(item, "outside_zone", null));
    } else if (!state.complete) {
      rows.push(blocked(item, "too_many_records", null));
    } else if (
      conflicting.has(item.name) &&
      item.type !== "MX" &&
      item.purpose !== "dmarc"
    ) {
      rows.push(blocked(item, "type_conflict", describe(state.records)));
    } else if (item.purpose === "spf") {
      spfByName.set(item.name, [...(spfByName.get(item.name) ?? []), item]);
    } else {
      rows.push(evaluateOne(item, state.records));
    }
  }
  for (const [name, items] of spfByName) {
    const state = held.get(name);
    if (!state) continue;
    const [head] = items;
    if (!head) continue;
    if (state.records.some((row) => row.type === "CNAME")) {
      rows.push(blocked(head, "type_conflict", describe(state.records)));
    } else {
      // eslint-disable-next-line no-await-in-loop
      rows.push(await evaluateSpf(items, state.records, warnings));
    }
  }
  return rows.sort((a, b) =>
    `${a.record.name}\u0000${a.record.type}\u0000${a.record.proposed ?? ""}`.localeCompare(
      `${b.record.name}\u0000${b.record.type}\u0000${b.record.proposed ?? ""}`,
    ),
  );
}

interface Located {
  row: ConnectionRow;
  provider: DnsProvider;
  zone: DnsZone;
}

// zone lookup
async function locate(rows: ConnectionRow[], host: string) {
  const found: Located[] = [];
  const skipped: DnsPlanView["skippedConnections"] = [];
  await Promise.all(
    rows.map(async (row) => {
      try {
        const { provider, connection } = await providerForConnection(row);
        const zone = await provider.findZone(host);
        if (zone) found.push({ row: connection, provider, zone });
      } catch (error) {
        const code =
          error instanceof NewsletterInfrastructureError
            ? error.code
            : "dns_provider_unavailable";
        if (code === "dns_credentials_rejected") await noteRejected(row.id);
        skipped.push({ connectionId: row.id, name: row.name, code });
      }
    }),
  );
  found.sort((a, b) => a.row.name.localeCompare(b.row.name));
  skipped.sort((a, b) => a.name.localeCompare(b.name));
  return { found, skipped };
}

function emptyView(
  collected: { target: DnsTargetInput; lookupHost: string; warnings: string[] },
  status: PlanStatus,
): DnsPlanView {
  return {
    status,
    target: collected.target,
    domain: collected.target.domain,
    connection: null,
    candidates: [],
    skippedConnections: [],
    zone: null,
    records: [],
    warnings: collected.warnings,
    planHash: null,
  };
}

export async function buildDnsPlan(input: {
  publisherId: string;
  target: DnsTargetInput;
  connectionId?: string;
}): Promise<BuiltPlan> {
  const collected = await collectNeededRecords(input.publisherId, input.target);
  const none = (view: DnsPlanView): BuiltPlan => ({
    view,
    writes: [],
    provider: null,
    connection: null,
    zone: null,
  });
  if (!collected.records.length)
    return none(emptyView(collected, "no_records"));
  const rows = input.connectionId
    ? [await loadDnsConnection(input.publisherId, input.connectionId)]
    : await listDnsConnectionRows(input.publisherId);
  if (!rows.length) return none(emptyView(collected, "no_connections"));
  const { found, skipped } = await locate(rows, collected.lookupHost);
  const base = {
    ...emptyView(collected, "no_zone"),
    skippedConnections: skipped,
  };
  if (!found.length) return none(base);
  if (found.length > 1) {
    return none({
      ...base,
      status: "choose_connection",
      candidates: found.map((item) => ({
        connectionId: item.row.id,
        name: item.row.name,
        accountName: item.row.accountName,
        zoneName: item.zone.name,
      })),
    });
  }
  const [chosen] = found;
  if (!chosen) return none(base);
  const warnings = [...collected.warnings];
  const rowsPlanned = await evaluate(
    collected.records,
    chosen.zone,
    chosen.provider,
    warnings,
  );
  const records = rowsPlanned.map((item) => item.record);
  const writes = rowsPlanned.flatMap((item) =>
    item.write ? [{ record: item.record, write: item.write }] : [],
  );
  const connection = {
    id: chosen.row.id,
    name: chosen.row.name,
    accountId: chosen.row.accountId,
    accountName: chosen.row.accountName,
  };
  const zone = { id: chosen.zone.id, name: chosen.zone.name };
  const uniqueWarnings = [...new Set(warnings)];
  const view: DnsPlanView = {
    ...base,
    status: "ready",
    connection,
    zone,
    records,
    warnings: uniqueWarnings,
    skippedConnections: skipped,
    planHash: sha({
      publisherId: input.publisherId,
      connectionId: connection.id,
      zoneId: zone.id,
      target: collected.target,
      records: rowsPlanned.map(({ record, write }) => ({
        ...record,
        recordId: write?.kind === "update" ? write.recordId : null,
      })),
    }),
  };
  return {
    view,
    writes,
    provider: chosen.provider,
    connection: chosen.row,
    zone: chosen.zone,
  };
}

// plan only
export async function planDnsPublish(input: {
  publisherId: string;
  target: DnsTargetInput;
  connectionId?: string;
}): Promise<DnsPlanView> {
  return (await buildDnsPlan(input)).view;
}

async function withDnsLock<T>(
  connectionId: string,
  action: () => Promise<T>,
): Promise<T> {
  return db().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`dns-connection:${connectionId}`}, 0))`,
    );
    return action();
  });
}

const change = (record: PlanRecord) => ({
  type: record.type,
  name: record.name,
  purpose: record.purpose,
  action: record.action,
});

// gated write
export async function applyDnsPublish(input: {
  publisherId: string;
  target: DnsTargetInput;
  connectionId?: string;
  planHash: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  let { connectionId } = input;
  if (!connectionId) {
    const first = (await buildDnsPlan(input)).view;
    if (first.status === "choose_connection")
      return dnsFail(409, "connection_required");
    if (first.status !== "ready" || !first.connection)
      return dnsFail(409, first.status);
    connectionId = first.connection.id;
  }
  const lockedId = connectionId;
  return withDnsLock(lockedId, async () => {
    const built = await buildDnsPlan({ ...input, connectionId: lockedId });
    if (
      built.view.status !== "ready" ||
      !built.provider ||
      !built.connection ||
      !built.zone
    )
      return dnsFail(409, built.view.status);
    if (built.view.planHash !== input.planHash)
      return dnsFail(409, "plan_stale");
    if (!built.writes.length) return dnsFail(400, "no_changes");
    const { provider, connection, zone, view } = built;
    const base = {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      targetType: "dns_publish",
      targetId: connection.id,
    };
    await db().transaction((tx) =>
      recordPublisherAudit(tx, {
        ...base,
        action: "dns.publish",
        previous: {
          changes: built.writes.map(({ record }) => ({
            ...change(record),
            value: record.current,
          })),
        },
        next: {
          status: "started",
          planHash: input.planHash,
          connection: view.connection?.name,
          zone: zone.name,
          target: view.target,
          actorRole: role,
          changes: built.writes.map(({ record }) => ({
            ...change(record),
            value: record.proposed,
          })),
        },
      }),
    );
    const applied: PlanRecord[] = [];
    try {
      for (const { record, write } of built.writes) {
        if (write.kind === "create") {
          // eslint-disable-next-line no-await-in-loop
          const created = await provider.createRecord(zone.id, write.input);
          // eslint-disable-next-line no-await-in-loop
          await db()
            .insert(dnsCreatedRecord)
            .values({
              publisherId: input.publisherId,
              connectionId: connection.id,
              connectionName: connection.name,
              zoneId: zone.id,
              zoneName: zone.name,
              providerRecordId: created.id,
              type: write.input.type,
              name: write.input.name,
              content: write.input.content,
              purpose: record.purpose,
              planHash: input.planHash,
              createdBy: input.caller.actor,
            })
            .onConflictDoNothing();
        } else {
          // eslint-disable-next-line no-await-in-loop
          await provider.updateRecord(zone.id, write.recordId, write.patch);
        }
        applied.push(record);
      }
    } catch (error) {
      const code =
        error instanceof NewsletterInfrastructureError
          ? error.code
          : "dns_write_failed";
      if (code === "dns_credentials_rejected")
        await noteRejected(connection.id);
      await db().transaction((tx) =>
        recordPublisherAudit(tx, {
          ...base,
          action: "dns.publish_result",
          previous: null,
          next: {
            status: "failed",
            code,
            planHash: input.planHash,
            applied: applied.length,
            requested: built.writes.length,
            changes: applied.map(change),
          },
        }),
      );
      throw error instanceof NewsletterInfrastructureError
        ? error
        : new NewsletterInfrastructureError(502, "dns_write_failed");
    }
    await db().transaction((tx) =>
      recordPublisherAudit(tx, {
        ...base,
        action: "dns.publish_result",
        previous: null,
        next: {
          status: "applied",
          planHash: input.planHash,
          applied: applied.length,
          requested: built.writes.length,
          changes: applied.map(change),
        },
      }),
    );
    return {
      status: "applied" as const,
      connectionId: connection.id,
      zone: { id: zone.id, name: zone.name },
      applied: applied.map((record) => ({
        type: record.type,
        name: record.name,
        action: record.action,
        purpose: record.purpose,
      })),
      unchanged: view.records.filter((record) => record.action === "unchanged")
        .length,
      blocked: view.records.filter((record) => record.action === "blocked")
        .length,
    };
  });
}

// created records
export async function listCreatedDnsRecords(
  publisherId: string,
  connectionId?: string,
) {
  const rows = await db()
    .select()
    .from(dnsCreatedRecord)
    .where(
      and(
        eq(dnsCreatedRecord.publisherId, publisherId),
        connectionId
          ? eq(dnsCreatedRecord.connectionId, connectionId)
          : undefined,
      ),
    )
    .orderBy(desc(dnsCreatedRecord.createdAt))
    .limit(200);
  return {
    records: rows.map((row) => ({
      id: row.id,
      connectionId: row.connectionId,
      connectionName: row.connectionName,
      zoneName: row.zoneName,
      type: row.type,
      name: row.name,
      content: row.content,
      purpose: row.purpose,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}
