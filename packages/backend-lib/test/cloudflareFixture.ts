/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/unbound-method */
import axios from "axios";
import { randomUUID } from "crypto";

export interface CfRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl: number;
}

export interface CfZone {
  id: string;
  name: string;
  accountId: string;
  records: CfRecord[];
}

export interface CfCall {
  method: string;
  url: string;
  token: string;
  params: Record<string, unknown> | undefined;
  body: Record<string, unknown> | undefined;
  form: Record<string, string> | undefined;
}

export interface TelnyxDomainFixture {
  id: string;
  domain: string;
  records: Record<string, unknown>[];
}

export interface OauthGrant {
  access: string;
  refresh?: string;
  expiresIn?: number;
}

const CF = "https://api.cloudflare.com/client/v4";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const TELNYX = "https://api.telnyx.com/v2";

const reply = (status: number, data: unknown) =>
  Promise.resolve({ status, data, headers: {} } as never);
const ok = (result: unknown, extra: Record<string, unknown> = {}) =>
  reply(200, { success: true, errors: [], messages: [], result, ...extra });

// Cloudflare fixture
export class CloudflareFixture {
  zones: CfZone[] = [];

  // token accounts
  tokens = new Map<string, { id: string; name: string }[]>();

  codes = new Map<string, OauthGrant>();

  refreshGrants = new Map<string, OauthGrant>();

  // token status
  tokenStatus: number | undefined;

  calls: CfCall[] = [];

  // write failure
  failWrite: ((call: CfCall) => number | undefined) | undefined;

  onCall: ((call: CfCall) => void | Promise<void>) | undefined;

  telnyx: TelnyxDomainFixture[] = [];

  install(): void {
    jest.mocked(axios.request).mockReset();
    jest.mocked(axios.request).mockImplementation(async (request) => {
      const headers = (request.headers ?? {}) as Record<string, string>;
      const url = String(request.url);
      const form =
        url === TOKEN_URL && typeof request.data === "string"
          ? Object.fromEntries(new URLSearchParams(request.data))
          : undefined;
      const call: CfCall = {
        method: String(request.method),
        url,
        token: headers.Authorization?.replace("Bearer ", "") ?? "",
        params: request.params as Record<string, unknown> | undefined,
        body:
          form || typeof request.data === "string"
            ? undefined
            : (request.data as Record<string, unknown> | undefined),
        form,
      };
      this.calls.push(call);
      await this.onCall?.(call);
      if (url === TOKEN_URL) return this.tokenEndpoint(call);
      if (url.startsWith(CF))
        return this.cloudflare(call, url.slice(CF.length));
      if (url.startsWith(TELNYX))
        return this.telnyxApi(url.slice(TELNYX.length));
      return reply(404, {});
    });
  }

  addZone(
    name: string,
    accountId: string,
    records: Omit<CfRecord, "id" | "ttl">[] = [],
  ): CfZone {
    const zone: CfZone = {
      id: randomUUID().replace(/-/g, ""),
      name,
      accountId,
      records: records.map((record) => ({
        ...record,
        id: randomUUID().replace(/-/g, ""),
        ttl: 300,
      })),
    };
    this.zones.push(zone);
    return zone;
  }

  writes(): CfCall[] {
    return this.calls.filter(
      (call) => call.url.startsWith(CF) && call.method !== "GET",
    );
  }

  private visible(token: string) {
    return this.tokens.get(token);
  }

  private tokenEndpoint(call: CfCall) {
    if (this.tokenStatus)
      return reply(this.tokenStatus, { error: "server_error" });
    const form = call.form ?? {};
    const grant =
      form.grant_type === "authorization_code"
        ? this.codes.get(form.code ?? "")
        : this.refreshGrants.get(form.refresh_token ?? "");
    if (!grant) return reply(400, { error: "invalid_grant" });
    return reply(200, {
      access_token: grant.access,
      token_type: "bearer",
      ...(grant.refresh ? { refresh_token: grant.refresh } : {}),
      ...(grant.expiresIn === undefined ? {} : { expires_in: grant.expiresIn }),
    });
  }

  private cloudflare(call: CfCall, path: string) {
    const accounts = this.visible(call.token);
    if (!accounts)
      return reply(401, {
        success: false,
        errors: [{ code: 10000, message: "Authentication error" }],
        result: null,
      });
    if (path === "/accounts" && call.method === "GET") return ok(accounts);
    const reachable = this.zones.filter((zone) =>
      accounts.some((account) => account.id === zone.accountId),
    );
    if (path === "/zones" && call.method === "GET") {
      const name = call.params?.name as string | undefined;
      const account = call.params?.["account.id"] as string | undefined;
      const hits = reachable.filter(
        (zone) =>
          (!name || zone.name === name) &&
          (!account || zone.accountId === account),
      );
      return ok(
        hits.map((zone) => ({
          id: zone.id,
          name: zone.name,
          account: { id: zone.accountId },
        })),
        { result_info: { total_count: hits.length } },
      );
    }
    const match = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(path);
    const zone = match && reachable.find((item) => item.id === match[1]);
    if (!match || !zone)
      return reply(404, {
        success: false,
        errors: [{ code: 7003, message: "no route" }],
        result: null,
      });
    if (call.method === "GET") {
      const name = call.params?.name as string | undefined;
      const type = call.params?.type as string | undefined;
      const hits = zone.records.filter(
        (record) =>
          (!name || record.name === name) && (!type || record.type === type),
      );
      return ok(hits, { result_info: { total_count: hits.length } });
    }
    const failed = this.failWrite?.(call);
    if (failed)
      return reply(failed, {
        success: false,
        errors: [{ code: 1004, message: "rejected" }],
        result: null,
      });
    if (call.method === "POST") {
      const body = call.body!;
      const record: CfRecord = {
        id: randomUUID().replace(/-/g, ""),
        type: String(body.type),
        name: String(body.name),
        content: String(body.content),
        ttl: Number(body.ttl ?? 1),
        ...(body.proxied === undefined
          ? {}
          : { proxied: Boolean(body.proxied) }),
      };
      zone.records.push(record);
      return ok(record);
    }
    const record = zone.records.find((item) => item.id === match[2]);
    if (!record)
      return reply(404, { success: false, errors: [], result: null });
    Object.assign(record, call.body);
    return ok(record);
  }

  private telnyxApi(path: string) {
    if (path === "/email_domains") {
      return reply(200, {
        data: this.telnyx.map((item) => ({
          id: item.id,
          domain: item.domain,
          status: "pending",
          usable_for_sending: false,
        })),
        meta: { total_pages: 1 },
      });
    }
    const match = /^\/email_domains\/([^/]+)\/dns_records$/.exec(path);
    const domain = match && this.telnyx.find((item) => item.id === match[1]);
    if (!domain) return reply(404, {});
    return reply(200, { data: domain.records });
  }
}

// Telnyx record
export const telnyxRecord = (
  purpose: string,
  recordType: string,
  host: string,
  value: string,
  required = true,
  priority: number | null = null,
) => ({
  id: randomUUID(),
  purpose,
  record_type: recordType,
  host,
  value,
  actual_value: null,
  priority,
  required,
  status: "pending",
});
