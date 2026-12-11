// DNS provider seam
export interface DnsAccount {
  id: string;
  name: string;
}

export interface DnsZone {
  id: string;
  name: string;
  accountId: string | null;
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
}

export interface DnsRecordInput {
  type: "CNAME" | "TXT";
  name: string;
  content: string;
  proxied?: boolean;
}

export interface DnsRecordPatch {
  content?: string;
  proxied?: boolean;
}

export interface DnsRecordQuery {
  name: string;
  type?: string;
}

export interface DnsRecordPage {
  records: DnsRecord[];
  // completeness flag
  complete: boolean;
}

export interface DnsProvider {
  readonly kind: "cloudflare";
  // credentials check
  verify(): Promise<DnsAccount[]>;
  listAccounts(): Promise<DnsAccount[]>;
  findZone(hostname: string): Promise<DnsZone | null>;
  countZones(): Promise<number>;
  listRecords(zoneId: string, query: DnsRecordQuery): Promise<DnsRecordPage>;
  createRecord(zoneId: string, input: DnsRecordInput): Promise<DnsRecord>;
  updateRecord(
    zoneId: string,
    recordId: string,
    patch: DnsRecordPatch,
  ): Promise<DnsRecord>;
}

export const DNS_REQUIRED_PERMISSIONS = [
  "Account: Read",
  "Zone: Read",
  "DNS: Edit",
] as const;
