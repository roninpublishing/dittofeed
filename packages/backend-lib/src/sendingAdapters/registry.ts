// eslint-disable-next-line import/no-cycle
import { sendgridAdapter } from "./sendgrid";
import { SendingAdapter, SendingProviderKind } from "./types";

const adapters: Record<SendingProviderKind, SendingAdapter> = {
  SendGrid: sendgridAdapter,
};

export function sendingAdapterFor(kind: SendingProviderKind): SendingAdapter {
  return adapters[kind];
}
