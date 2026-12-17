import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { field, list, text } from "../sendingAdapters/telnyxJson";
import { CloudflareHttpResponse, cloudflareRequest } from "./cloudflareHttp";
import {
  DnsAccount,
  DnsProvider,
  DnsRecord,
  DnsRecordInput,
  DnsRecordPage,
  DnsRecordPatch,
  DnsRecordQuery,
  DnsZone,
} from "./types";

const PAGE = 100;

// provider failure
export function cloudflareFailure(
  status: number,
): NewsletterInfrastructureError {
  if (status === 401 || status === 403)
    return new NewsletterInfrastructureError(502, "dns_credentials_rejected");
  if (status === 429 || status >= 500 || status === 0)
    return new NewsletterInfrastructureError(502, "dns_provider_unavailable");
  return new NewsletterInfrastructureError(502, "dns_provider_rejected");
}

function succeeded(response: CloudflareHttpResponse): unknown {
  if (response.status < 200 || response.status >= 300)
    throw cloudflareFailure(response.status);
  if (field(response.data, "success") === false) throw cloudflareFailure(400);
  return response.data;
}

// zone candidates
export function zoneCandidates(hostname: string): string[] {
  const parts = hostname.toLowerCase().replace(/\.$/, "").split(".");
  const candidates: string[] = [];
  for (let index = 0; index <= parts.length - 2; index += 1) {
    candidates.push(parts.slice(index).join("."));
  }
  return candidates;
}

function recordOf(value: unknown): DnsRecord | null {
  const id = text(field(value, "id"));
  const type = text(field(value, "type"));
  const name = text(field(value, "name"));
  const content = text(field(value, "content"));
  if (!id || !type || !name || content === undefined) return null;
  const proxied = field(value, "proxied");
  const ttl = field(value, "ttl");
  return {
    id,
    type: type.toUpperCase(),
    name: name.toLowerCase(),
    content,
    ...(typeof proxied === "boolean" ? { proxied } : {}),
    ...(typeof ttl === "number" ? { ttl } : {}),
  };
}

export class CloudflareDnsProvider implements DnsProvider {
  readonly kind = "cloudflare" as const;

  constructor(
    private readonly token: string,
    private readonly accountId: string | null,
  ) {}

  private scope(): Record<string, string> {
    return this.accountId ? { "account.id": this.accountId } : {};
  }

  async listAccounts(): Promise<DnsAccount[]> {
    const response = await cloudflareRequest({
      token: this.token,
      method: "GET",
      path: "/accounts",
      query: { per_page: 50 },
    });
    return list(field(succeeded(response), "result")).flatMap((item) => {
      const id = text(field(item, "id"));
      const name = text(field(item, "name"));
      return id && name ? [{ id, name }] : [];
    });
  }

  verify(): Promise<DnsAccount[]> {
    return this.listAccounts();
  }

  async findZone(hostname: string): Promise<DnsZone | null> {
    for (const candidate of zoneCandidates(hostname)) {
      // eslint-disable-next-line no-await-in-loop
      const response = await cloudflareRequest({
        token: this.token,
        method: "GET",
        path: "/zones",
        query: { name: candidate, per_page: 5, ...this.scope() },
      });
      const hit = list(field(succeeded(response), "result")).find(
        (item) => text(field(item, "name"))?.toLowerCase() === candidate,
      );
      const id = text(field(hit, "id"));
      if (id)
        return {
          id,
          name: candidate,
          accountId: text(field(field(hit, "account"), "id")) ?? null,
        };
    }
    return null;
  }

  async countZones(): Promise<number> {
    const response = await cloudflareRequest({
      token: this.token,
      method: "GET",
      path: "/zones",
      query: { per_page: 1, ...this.scope() },
    });
    const body = succeeded(response);
    const total = field(field(body, "result_info"), "total_count");
    return typeof total === "number"
      ? total
      : list(field(body, "result")).length;
  }

  async listRecords(
    zoneId: string,
    query: DnsRecordQuery,
  ): Promise<DnsRecordPage> {
    const response = await cloudflareRequest({
      token: this.token,
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      query: {
        name: query.name,
        per_page: PAGE,
        ...(query.type ? { type: query.type } : {}),
      },
    });
    const body = succeeded(response);
    const records = list(field(body, "result")).flatMap((item) => {
      const record = recordOf(item);
      return record ? [record] : [];
    });
    const total = field(field(body, "result_info"), "total_count");
    return {
      records,
      complete: typeof total !== "number" || total <= records.length,
    };
  }

  async createRecord(
    zoneId: string,
    input: DnsRecordInput,
  ): Promise<DnsRecord> {
    const response = await cloudflareRequest({
      token: this.token,
      method: "POST",
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      body: {
        type: input.type,
        name: input.name,
        content: input.content,
        // automatic TTL
        ttl: 1,
        ...(input.type === "CNAME" ? { proxied: false } : {}),
      },
    });
    const record = recordOf(field(succeeded(response), "result"));
    if (!record) throw cloudflareFailure(502);
    return record;
  }

  async updateRecord(
    zoneId: string,
    recordId: string,
    patch: DnsRecordPatch,
  ): Promise<DnsRecord> {
    const response = await cloudflareRequest({
      token: this.token,
      method: "PATCH",
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      body: patch,
    });
    const record = recordOf(field(succeeded(response), "result"));
    if (!record) throw cloudflareFailure(502);
    return record;
  }
}
