/* eslint-disable arrow-body-style */
import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { getOrCreateWriteKey, getWriteKeys } from "backend-lib/src/auth";
import { db, upsert } from "backend-lib/src/db";
import * as schema from "backend-lib/src/db/schema";
import {
  DefaultSenderError,
  getDefaultSender,
  setDefaultSender,
} from "backend-lib/src/defaultSender";
import { upsertEmailProvider } from "backend-lib/src/messaging/email";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { FastifyInstance } from "fastify";
import { schemaValidate } from "isomorphic-lib/src/resultHandling/schemaValidation";
import {
  BadRequestResponse,
  DefaultEmailProviderResource,
  DefaultSenderResource,
  DeleteWriteKeyResource,
  EmptyResponse,
  GetDefaultSenderRequest,
  ListWriteKeyRequest,
  ListWriteKeyResource,
  UpsertDefaultEmailProviderRequest,
  UpsertDefaultSenderRequest,
  UpsertEmailProviderRequest,
  UpsertWriteKeyResource,
  WorkspaceWideEmailProviders,
  WriteKeyResource,
} from "isomorphic-lib/src/types";

// eslint-disable-next-line @typescript-eslint/require-await
export default async function settingsController(fastify: FastifyInstance) {
  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/email-providers",
    {
      schema: {
        description: "Create or update email provider",
        tags: ["Settings"],
        body: UpsertEmailProviderRequest,
        response: {
          201: EmptyResponse,
          400: BadRequestResponse,
        },
      },
    },
    async (request, reply) => {
      await upsertEmailProvider(request.body);
      return reply.status(201).send();
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/email-providers/default",
    {
      schema: {
        description: "Create or update email provider default",
        tags: ["Settings"],
        body: UpsertDefaultEmailProviderRequest,
        response: {
          201: EmptyResponse,
          400: BadRequestResponse,
        },
      },
    },
    async (request, reply) => {
      const { workspaceId, fromAddress } = request.body;
      const selection =
        "emailProviderId" in request.body
          ? eq(schema.emailProvider.id, request.body.emailProviderId)
          : eq(schema.emailProvider.type, request.body.emailProvider);
      const emailProvider = await db().query.emailProvider.findFirst({
        where: and(
          eq(schema.emailProvider.workspaceId, workspaceId),
          selection,
        ),
        columns: { id: true, type: true },
      });
      if (
        !emailProvider ||
        schemaValidate(emailProvider.type, WorkspaceWideEmailProviders).isErr()
      ) {
        return reply.status(400).send({
          message: "Invalid payload. Email provider is unavailable.",
        });
      }
      const resource: DefaultEmailProviderResource = {
        workspaceId,
        emailProviderId: emailProvider.id,
        fromAddress,
      };

      await upsert({
        table: schema.defaultEmailProvider,
        values: resource,
        target: [schema.defaultEmailProvider.workspaceId],
        set: resource,
      });

      return reply.status(201).send();
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().get(
    "/default-sender",
    {
      schema: {
        description:
          "Get the default sender (From) that prefills new email templates.",
        tags: ["Settings"],
        querystring: GetDefaultSenderRequest,
        response: {
          200: DefaultSenderResource,
        },
      },
    },
    async (request, reply) => {
      const { workspaceId } = request.query;
      const sender = await getDefaultSender(workspaceId);
      return reply.status(200).send({ workspaceId, sender });
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/default-sender",
    {
      schema: {
        description:
          "Set or clear the default sender (From). Accepts Name <address> or a plain address and needs no email provider.",
        tags: ["Settings"],
        body: UpsertDefaultSenderRequest,
        response: {
          200: DefaultSenderResource,
          400: BadRequestResponse,
        },
      },
    },
    async (request, reply) => {
      const { workspaceId, sender } = request.body;
      try {
        const saved = await setDefaultSender({ workspaceId, sender });
        return await reply.status(200).send({ workspaceId, sender: saved });
      } catch (e) {
        if (e instanceof DefaultSenderError) {
          return reply.status(400).send({
            message:
              "Invalid payload. Use Name <address> or a plain email address.",
          });
        }
        throw e;
      }
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/write-keys",
    {
      schema: {
        description: "Create a write key.",
        tags: ["Settings"],
        body: UpsertWriteKeyResource,
        response: {
          200: WriteKeyResource,
        },
      },
    },
    async (request, reply) => {
      const { workspaceId, writeKeyName } = request.body;

      await getOrCreateWriteKey({
        workspaceId,
        writeKeyName,
      });
      return reply.status(204).send();
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().get(
    "/write-keys",
    {
      schema: {
        description: "Get write keys.",
        tags: ["Settings"],
        querystring: ListWriteKeyRequest,
        response: {
          200: ListWriteKeyResource,
        },
      },
    },
    async (request, reply) => {
      const resource = await getWriteKeys({
        workspaceId: request.query.workspaceId,
      });
      return reply.status(200).send(resource);
    },
  );

  fastify.withTypeProvider<TypeBoxTypeProvider>().delete(
    "/write-keys",
    {
      schema: {
        description: "Delete a write key.",
        tags: ["Settings"],
        body: DeleteWriteKeyResource,
        response: {
          204: EmptyResponse,
        },
      },
    },
    async (request, reply) => {
      const { workspaceId, writeKeyName } = request.body;
      const result = await db()
        .delete(schema.secret)
        .where(
          and(
            eq(schema.secret.workspaceId, workspaceId),
            eq(schema.secret.name, writeKeyName),
            inArray(
              schema.secret.id,
              db()
                .select({ id: schema.writeKey.secretId })
                .from(schema.writeKey)
                .where(eq(schema.writeKey.workspaceId, workspaceId)),
            ),
            notInArray(
              schema.secret.id,
              db()
                .select({ id: schema.adminApiKey.secretId })
                .from(schema.adminApiKey),
            ),
          ),
        )
        .returning();
      if (!result.length) {
        return reply.status(404).send();
      }
      return reply.status(204).send();
    },
  );
}
