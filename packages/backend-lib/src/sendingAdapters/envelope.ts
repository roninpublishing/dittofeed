import { MailDataRequired } from "@sendgrid/mail";

import { ChannelType, EmailServiceProviderSuccess } from "../types";
import {
  AcceptedMessage,
  AcceptedTemplate,
  EnvelopeLane,
  EnvelopeV2,
  NeutralAddress,
  NeutralEnvelope,
  NeutralMessage,
  StoredEnvelope,
} from "./types";

type MailAddress = MailDataRequired["from"];

function address(value: MailAddress): NeutralAddress {
  return typeof value === "string"
    ? value
    : { email: value.email, name: value.name };
}
function single(value: MailDataRequired["to"]): NeutralAddress {
  const only = Array.isArray(value) ? value[0] : value;
  return address(only ?? "");
}

export function neutralMessage(mailData: MailDataRequired): NeutralMessage {
  const { from, to, subject, html, replyTo, headers, attachments } = mailData;
  return {
    from: address(from),
    to: single(to),
    ...(subject !== undefined ? { subject } : {}),
    html: html ?? "",
    ...(replyTo ? { replyTo: address(replyTo) } : {}),
    ...(headers ? { headers: { ...headers } } : {}),
    ...(attachments
      ? {
          attachments: attachments.map(({ content, filename, type }) => ({
            content,
            filename,
            ...(type !== undefined ? { type } : {}),
          })),
        }
      : {}),
  };
}

export function acceptedTemplate(success: AcceptedMessage): AcceptedTemplate {
  const { variant } = success;
  if (variant.type !== ChannelType.Email) {
    throw new Error("Email success template required");
  }
  const { provider: _provider, ...rest } = variant;
  return { ...success, variant: rest };
}

export function isEnvelopeV2(envelope: StoredEnvelope): envelope is EnvelopeV2 {
  return "version" in envelope;
}

export function envelopeLane(envelope: StoredEnvelope): EnvelopeLane {
  if (isEnvelopeV2(envelope)) return envelope.lane ?? {};
  return envelope.providerPoolName
    ? { providerPoolName: envelope.providerPoolName }
    : {};
}

export function acceptedVariant(
  success: AcceptedMessage | AcceptedTemplate,
  provider: EmailServiceProviderSuccess,
) {
  const { variant } = success;
  if (variant.type !== ChannelType.Email) return variant;
  const rest = Object.fromEntries(
    Object.entries(variant).filter(([key]) => key !== "provider"),
  );
  return { ...rest, provider };
}

export function normalizeEnvelope(
  envelope: StoredEnvelope,
  sendId: string,
): NeutralEnvelope {
  if (isEnvelopeV2(envelope)) return envelope;
  return {
    version: 2,
    newsletterSendId: sendId,
    mailData: neutralMessage(envelope.mailData),
    success: acceptedTemplate(envelope.success),
    tags: envelope.tags,
    recipients: envelope.recipients,
    subscriptionGroupId: envelope.subscriptionGroupId,
    lane: envelopeLane(envelope),
    legacy: { mailData: envelope.mailData, region: envelope.region },
  };
}
