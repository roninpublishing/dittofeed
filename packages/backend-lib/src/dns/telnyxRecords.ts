import { telnyxRequest } from "../sendingAdapters/telnyxClient";
import {
  credentialOf,
  remoteDomains,
  telnyxFailure,
} from "../sendingAdapters/telnyxInspect";
import { field, list, text } from "../sendingAdapters/telnyxJson";
import { SendingTruck } from "../sendingAdapters/types";

export type ProviderRecordType = "CNAME" | "TXT" | "MX";

export interface ProviderDnsRecord {
  type: ProviderRecordType;
  host: string;
  value: string;
  purpose?: string;
}

function recordType(value: string | undefined): ProviderRecordType | null {
  switch (value?.toUpperCase()) {
    case "CNAME":
      return "CNAME";
    case "TXT":
      return "TXT";
    case "MX":
      return "MX";
    default:
      return null;
  }
}

// Telnyx records
export async function telnyxDomainRecords(
  truck: SendingTruck,
  domain: string,
): Promise<ProviderDnsRecord[]> {
  const apiKey = credentialOf(truck);
  if (!apiKey) return [];
  const match = (await remoteDomains(apiKey)).find(
    (item) => item.domain === domain,
  );
  if (!match) return [];
  const response = await telnyxRequest({
    apiKey,
    method: "GET",
    path: `/email_domains/${encodeURIComponent(match.id)}/dns_records`,
  });
  if (response.status !== 200) throw telnyxFailure(response.status);
  const data = field(response.data, "data");
  const items = Array.isArray(data) ? data : list(field(data, "dns_records"));
  return items.flatMap((item) => {
    const type = recordType(text(field(item, "record_type")));
    const host = text(field(item, "host"));
    const value = text(field(item, "value"));
    if (!type || !host || value === undefined) return [];
    const purpose = text(field(item, "purpose"));
    return [{ type, host, value, ...(purpose ? { purpose } : {}) }];
  });
}
