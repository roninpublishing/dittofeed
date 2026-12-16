import axios from "axios";

export const TELNYX_API = "https://api.telnyx.com/v2";

export interface TelnyxHttpResponse {
  status: number;
  data: unknown;
  header(name: string): string | undefined;
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value))
      return value[0] === undefined ? undefined : String(value[0]);
    return value === undefined || value === null ? undefined : String(value);
  }
  return undefined;
}

// provider request, never throws on an HTTP status
export async function telnyxRequest(input: {
  apiKey: string;
  method: "GET" | "POST" | "PATCH";
  path: string;
  params?: Record<string, string | number>;
  body?: string;
  headers?: Record<string, string>;
}): Promise<TelnyxHttpResponse> {
  const response = await axios.request({
    method: input.method,
    url: `${TELNYX_API}${input.path}`,
    params: input.params,
    data: input.body,
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      Accept: "application/json",
      ...(input.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
      ...input.headers,
    },
    timeout: 30000,
    maxRedirects: 0,
    validateStatus: () => true,
  });
  const result: { status: number; headers: unknown; data: unknown } = response;
  return {
    status: result.status,
    data: result.data,
    header: (name) => headerValue(result.headers, name),
  };
}
