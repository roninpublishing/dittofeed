// eslint-disable-next-line import/no-cycle
import { sendgridAdapter } from "./sendgrid";
import { SendingAdapter, SendingProviderKind } from "./types";

const adapters: Record<SendingProviderKind, SendingAdapter> = {
  SendGrid: sendgridAdapter,
};

export function sendingAdapterFor(kind: SendingProviderKind): SendingAdapter {
  return adapters[kind];
}

export function isSendingProvider(value: string): value is SendingProviderKind {
  return Object.hasOwn(adapters, value);
}
