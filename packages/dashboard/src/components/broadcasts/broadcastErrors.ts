const KNOWN_MESSAGES: Record<string, string> = {
  esp_selection_required: "Choose an ESP account before scheduling",
  esp_account_not_found: "The selected ESP account no longer exists",
  esp_account_not_ready: "The selected ESP account is not ready to send",
  account_connection_required: "The selected ESP account has no connection",
  selected_ip_paused: "The selected IP is paused",
  unsupported_esp_selection: "The selected ESP option is not supported",
  invalid_sender_email: "The sender email address is not valid",
  provider_writes_disabled: "Provider changes are disabled",
};

const SNAKE_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

function humanizeCode(code: string): string {
  const spaced = code.replace(/_/g, " ");
  return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
}

function readMessage(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data.length > 0 ? data : undefined;
  }
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  if ("message" in data && typeof data.message === "string") {
    return data.message;
  }
  if ("error" in data && typeof data.error === "string") {
    return data.error;
  }
  return undefined;
}

export function getApiErrorMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("response" in error) {
    const { response } = error;
    if (typeof response === "object" && response !== null) {
      if ("data" in response) {
        const fromBody = readMessage(response.data);
        if (fromBody) {
          return fromBody;
        }
      }
    }
  }
  if ("message" in error && typeof error.message === "string") {
    return error.message;
  }
  return undefined;
}

export function describeBroadcastError(
  error: unknown,
  fallback: string,
): string {
  const message = getApiErrorMessage(error);
  if (!message) {
    return fallback;
  }
  const known = KNOWN_MESSAGES[message];
  if (known) {
    return known;
  }
  if (SNAKE_CODE.test(message)) {
    return humanizeCode(message);
  }
  return message;
}

export function describeStartBroadcastError(error: unknown): string {
  return describeBroadcastError(error, "Could not start the broadcast");
}
