import axios, { AxiosRequestConfig } from "axios";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

export interface CloudflareHttpResponse {
  status: number;
  data: unknown;
}

// unreached status
async function send(
  config: AxiosRequestConfig,
): Promise<CloudflareHttpResponse> {
  try {
    const response = await axios.request({
      ...config,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    const result: { status: number; data: unknown } = response;
    return { status: result.status, data: result.data };
  } catch {
    return { status: 0, data: null };
  }
}

// API request
export function cloudflareRequest(input: {
  token: string;
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string | number>;
  body?: unknown;
}): Promise<CloudflareHttpResponse> {
  return send({
    method: input.method,
    url: `${CLOUDFLARE_API}${input.path}`,
    params: input.query,
    data: input.body,
    headers: {
      Authorization: `Bearer ${input.token}`,
      Accept: "application/json",
      ...(input.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
    },
    timeout: 15_000,
    maxContentLength: 1024 * 1024,
  });
}

// token request
export function cloudflareTokenRequest(input: {
  url: string;
  form: Record<string, string>;
}): Promise<CloudflareHttpResponse> {
  return send({
    method: "POST",
    url: input.url,
    data: new URLSearchParams(input.form).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    timeout: 10_000,
    maxContentLength: 64 * 1024,
  });
}
