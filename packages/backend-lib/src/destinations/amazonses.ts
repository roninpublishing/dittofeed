import {
  MessageTag,
  SendEmailCommand,
  SendEmailCommandOutput,
  SendEmailRequest,
  SESv2Client,
  SESv2ServiceException,
} from "@aws-sdk/client-sesv2";
import { err, ok, Result } from "neverthrow";
import MailComposer from "nodemailer/lib/mail-composer";
import Mail from "nodemailer/lib/mailer";
import { Overwrite } from "utility-types";

import logger from "../logger";
import { AmazonSesConfig, AmazonSesMailFields } from "../types";

export type SesMailData = Overwrite<
  AmazonSesMailFields,
  {
    tags?: Record<string, string>;
  }
> & {
  attachments?: Mail.Attachment[];
};

export async function sendMail({
  config,
  mailData,
}: {
  config: AmazonSesConfig;
  mailData: SesMailData;
}): Promise<Result<SendEmailCommandOutput, SESv2ServiceException | unknown>> {
  const { accessKeyId, secretAccessKey, region, endpoint } = config;
  const client = new SESv2Client({
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    ...(endpoint && { endpoint }),
  });

  const tags: MessageTag[] | undefined = mailData.tags
    ? Object.entries(mailData.tags).map(([Name, Value]) => ({
        Name,
        Value,
      }))
    : undefined;

  // Process attachments if they exist
  const attachments = Array.isArray(mailData.attachments)
    ? mailData.attachments
    : [];

  // Create mail options for MailComposer
  // Note: Bcc is excluded from MIME headers for privacy - SES v2 uses Destination.BccAddresses instead
  const mailOptions: Mail.Options = {
    from: mailData.from,
    to: mailData.to,
    subject: mailData.subject,
    cc: mailData.cc,
    html: mailData.html,
    attachments,
    headers: mailData.headers,
    replyTo: mailData.replyTo,
  };

  if (mailData.replyTo) {
    mailOptions.replyTo = mailData.replyTo;
  }

  // Use MailComposer to create raw email content
  const mailComposer = new MailComposer(mailOptions);

  let rawEmailContent: Buffer;
  try {
    // Build the message
    rawEmailContent = await mailComposer.compile().build();
  } catch (error) {
    logger().info(
      {
        templateId: mailData.tags?.templateId,
        workspaceId: mailData.tags?.workspaceId,
      },
      "Error sending ses email",
    );
    return err(error);
  }

  // Always use the Raw content interface with explicit destination parameters
  const input: SendEmailRequest = {
    FromEmailAddress: mailData.from,
    Destination: {
      ToAddresses: Array.isArray(mailData.to) ? mailData.to : [mailData.to],
      CcAddresses: mailData.cc,
      BccAddresses: mailData.bcc,
    },
    Content: {
      Raw: {
        Data: Uint8Array.from(rawEmailContent),
      },
    },
    EmailTags: tags,
  };

  // Add ReplyToAddresses if specified
  if (mailData.replyTo) {
    input.ReplyToAddresses = Array.isArray(mailData.replyTo)
      ? mailData.replyTo
      : [mailData.replyTo];
  }

  const command = new SendEmailCommand(input);

  try {
    const result = await client.send(command);
    return ok(result);
  } catch (error) {
    if (error instanceof SESv2ServiceException && !error.$retryable) {
      logger().info(
        {
          workspaceId: mailData.tags?.workspaceId,
          templateId: mailData.tags?.templateId,
        },
        "Non-retryable error sending ses email",
      );
      return err(error);
    }
    logger().error(
      {
        workspaceId: mailData.tags?.workspaceId,
        templateId: mailData.tags?.templateId,
      },
      "Retryable error sending ses email",
    );
    throw error;
  }
}
