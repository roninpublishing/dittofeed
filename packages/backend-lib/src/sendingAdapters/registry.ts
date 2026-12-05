// eslint-disable-next-line import/no-cycle
import { sendgridAdapter } from "./sendgrid";
// eslint-disable-next-line import/no-cycle
import { telnyxAdapter } from "./telnyx";
import { SendingAdapter, SendingProviderKind } from "./types";

export const SENDING_PROVIDERS: readonly SendingProviderKind[] = [
  "SendGrid",
  "Telnyx",
];

export class UnsupportedSendingProviderError extends Error {
  constructor() {
    super("Unsupported sending provider");
    this.name = "UnsupportedSendingProviderError";
    Object.setPrototypeOf(this, UnsupportedSendingProviderError.prototype);
  }
}

// adapters resolve at call time
function adapters(): Record<SendingProviderKind, SendingAdapter> {
  return { SendGrid: sendgridAdapter, Telnyx: telnyxAdapter };
}

export function isSendingProvider(value: string): value is SendingProviderKind {
  return SENDING_PROVIDERS.some((kind) => kind === value);
}

export function sendingAdapterFor(kind: SendingProviderKind): SendingAdapter {
  if (!isSendingProvider(kind)) throw new UnsupportedSendingProviderError();
  return adapters()[kind];
}

// providers whose unknown sends can be replayed
export function replayableProviders(): SendingProviderKind[] {
  return SENDING_PROVIDERS.filter(
    (kind) => adapters()[kind].capabilities.idempotency === "key_24h",
  );
}
