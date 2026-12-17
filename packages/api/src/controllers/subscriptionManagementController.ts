import formbody from "@fastify/formbody";
import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import { db } from "backend-lib/src/db";
import * as schema from "backend-lib/src/db/schema";
import logger from "backend-lib/src/logger";
import {
  getUserSubscriptions,
  lookupUserForSubscriptions,
  updateUserSubscriptions,
} from "backend-lib/src/subscriptionGroups";
import {
  generateSubscriptionManagementPage,
  renderStaticNoticePage,
} from "backend-lib/src/subscriptionManagementPage";
import {
  EmptyResponse,
  SubscriptionChange,
  UserSubscriptionsUpdate,
} from "backend-lib/src/types";
import { and, eq } from "drizzle-orm";
import { FastifyInstance, FastifyRequest } from "fastify";
import { schemaValidate } from "isomorphic-lib/src/resultHandling/schemaValidation";
import {
  SubscriptionManagementPageSubmissionRequest,
  SubscriptionParams,
} from "isomorphic-lib/src/types";

import { getRequestContextFastify } from "../buildApp/requestContext";

const PAGE_CONTENT_SECURITY_POLICY = "sandbox allow-forms";

const OneClickUnsubscribeRequest = Type.Object({
  "List-Unsubscribe": Type.Literal("One-Click"),
});

// RFC 8058 multipart body: exactly one List-Unsubscribe field, no files
async function readOneClickMultipart(
  request: FastifyRequest,
): Promise<string | null> {
  let value: string | null = null;
  try {
    for await (const part of request.parts({
      limits: { files: 0, fields: 1, parts: 1, fieldSize: 64 },
    })) {
      if (
        value !== null ||
        part.type !== "field" ||
        part.fieldname !== "List-Unsubscribe" ||
        part.fieldnameTruncated ||
        part.valueTruncated ||
        typeof part.value !== "string"
      ) {
        return null;
      }
      value = part.value;
    }
  } catch {
    return null;
  }
  return value;
}

function hasPreviewFlag(values: unknown): boolean {
  return typeof values === "object" && values !== null && "isPreview" in values;
}

async function canPreviewWorkspace(
  request: FastifyRequest,
  workspaceId: string,
): Promise<boolean> {
  // dashboard session check
  const context = await getRequestContextFastify(request);
  if (context.isErr()) {
    return false;
  }
  return context.value.memberRoles.some(
    (role) => role.workspaceId === workspaceId,
  );
}

export default async function subscriptionManagementController(
  fastify: FastifyInstance,
) {
  // Register formbody to accept application/x-www-form-urlencoded POST data
  await fastify.register(formbody);

  // sandbox header
  fastify.addHook("onSend", async (_request, reply, payload) => {
    const contentType = reply.getHeader("content-type");
    if (
      typeof contentType === "string" &&
      contentType.startsWith("text/html")
    ) {
      void reply.header(
        "Content-Security-Policy",
        PAGE_CONTENT_SECURITY_POLICY,
      );
    }
    return payload;
  });

  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/user-subscriptions",
    {
      schema: {
        description: "Allows users to manage their subscriptions.",
        body: UserSubscriptionsUpdate,
        response: {
          204: EmptyResponse,
          401: Type.Object({
            message: Type.String(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { workspaceId, identifier, identifierKey, hash, changes } =
        request.body;

      const userLookupResult = await lookupUserForSubscriptions({
        workspaceId,
        identifier,
        identifierKey,
        hash,
      });

      if (userLookupResult.isErr()) {
        return reply.status(401).send({
          message: "Invalid user hash.",
        });
      }

      const { userId } = userLookupResult.value;

      await updateUserSubscriptions({
        workspaceId,
        userUpdates: [
          {
            userId,
            changes,
          },
        ],
      });

      return reply.status(204).send();
    },
  );

  // Serve subscription management page as self-contained HTML
  fastify.withTypeProvider<TypeBoxTypeProvider>().get(
    "/page",
    {
      schema: {
        description:
          "Serves a self-contained subscription management page with inlined JavaScript.",
        querystring: SubscriptionParams,
        response: {
          200: Type.String(),
          401: Type.Object({
            message: Type.String(),
          }),
        },
      },
    },
    async (request, reply) => {
      const {
        w: workspaceId,
        i: identifier,
        ik: identifierKey,
        h: hash,
        s: subscriptionGroupId,
        sub,
        isPreview: isPreviewParam,
        success: successParam,
        error: errorParam,
        previewSubmitted: previewSubmittedParam,
        cancelled: cancelledParam,
      } = request.query;

      const isPreview = isPreviewParam === "true";
      const success = successParam === "true";
      const error = errorParam === "true";
      const previewSubmitted = previewSubmittedParam === "true";
      const cancelled = cancelledParam === "true";

      // preview cancel notice
      if (isPreview && cancelled) {
        return reply
          .type("text/html")
          .send(renderStaticNoticePage("No changes made", "Preview only."));
      }

      if (isPreview && !(await canPreviewWorkspace(request, workspaceId))) {
        return reply.status(401).send({
          message: "Unauthorized",
        });
      }

      // Look up user and workspace
      const [userLookupResult, workspace] = await Promise.all([
        isPreview
          ? null
          : lookupUserForSubscriptions({
              workspaceId,
              identifier,
              identifierKey,
              hash,
            }),
        db().query.workspace.findFirst({
          where: eq(schema.workspace.id, workspaceId),
        }),
      ]);

      let userId: string | undefined;
      if (userLookupResult) {
        if (userLookupResult.isErr()) {
          logger().info(
            {
              err: userLookupResult.error,
            },
            "Failed user lookup for subscription page",
          );
          return reply.status(401).send({
            message: "Unauthorized",
          });
        }
        userId = userLookupResult.value.userId;
      } else {
        // Preview mode
        userId = "123-preview";
      }

      if (!workspace) {
        logger().error({
          err: new Error("Workspace not found"),
        });
        return reply.status(401).send({
          message: "Unauthorized",
        });
      }

      // Pending and completed subscription change state
      let subscriptionChange: "Subscribe" | "Unsubscribe" | undefined;
      let pendingSubscriptionChange: "Subscribe" | "Unsubscribe" | undefined;
      let changedSubscriptionChannel: string | undefined;

      if (subscriptionGroupId) {
        const targetSubscriptionGroup =
          await db().query.subscriptionGroup.findFirst({
            where: and(
              eq(schema.subscriptionGroup.id, subscriptionGroupId),
              eq(schema.subscriptionGroup.workspaceId, workspaceId),
            ),
          });

        changedSubscriptionChannel = targetSubscriptionGroup?.channel;

        if (sub && targetSubscriptionGroup && !cancelled) {
          const requestedChange =
            sub === "1"
              ? SubscriptionChange.Subscribe
              : SubscriptionChange.Unsubscribe;
          if (success) {
            subscriptionChange = requestedChange;
          } else {
            pendingSubscriptionChange = requestedChange;
          }
        }
      }

      // Get user subscriptions
      const subscriptions = await getUserSubscriptions({
        userId,
        workspaceId,
      });

      // Generate the page HTML
      const html = await generateSubscriptionManagementPage({
        workspaceId,
        workspaceName: workspace.name,
        subscriptions,
        hash,
        identifier,
        identifierKey,
        isPreview,
        subscriptionChange,
        pendingSubscriptionChange,
        changedSubscriptionId: subscriptionGroupId,
        changedSubscriptionChannel,
        success,
        error,
        previewSubmitted,
        cancelled,
      });

      return reply.type("text/html").send(html);
    },
  );

  // Handle form submission for subscription preferences
  fastify.withTypeProvider<TypeBoxTypeProvider>().post(
    "/page",
    {
      schema: {
        description:
          "Handles form submission for subscription preferences and redirects back to the page. Also accepts RFC 8058 one-click unsubscribe POSTs authenticated by the signed query parameters.",
        body: Type.Union([
          SubscriptionManagementPageSubmissionRequest,
          OneClickUnsubscribeRequest,
        ]),
        response: {
          200: Type.String(),
          204: EmptyResponse,
          302: Type.Null(),
          400: Type.Object({
            message: Type.String(),
          }),
          401: Type.Object({
            message: Type.String(),
          }),
        },
      },
      // multipart one-click
      preValidation: async (request, reply) => {
        if (!request.isMultipart()) {
          return;
        }
        const value = await readOneClickMultipart(request);
        if (value !== "One-Click") {
          return reply.status(400).send({
            message: "Invalid unsubscribe request",
          });
        }
        request.body = { "List-Unsubscribe": value };
      },
    },
    async (request, reply) => {
      const { body } = request;
      // One-click unsubscribe
      if (!("w" in body)) {
        // preview links never write
        if (hasPreviewFlag(request.query)) {
          return reply.status(400).send({
            message: "Preview only",
          });
        }
        const params = schemaValidate(request.query, SubscriptionParams);
        if (params.isErr() || !params.value.s || params.value.sub !== "0") {
          return reply.status(400).send({
            message: "Invalid unsubscribe request",
          });
        }
        const {
          w: oneClickWorkspaceId,
          i: oneClickIdentifier,
          ik: oneClickIdentifierKey,
          h: oneClickHash,
          s: oneClickSubscriptionGroupId,
        } = params.value;

        const oneClickLookup = await lookupUserForSubscriptions({
          workspaceId: oneClickWorkspaceId,
          identifier: oneClickIdentifier,
          identifierKey: oneClickIdentifierKey,
          hash: oneClickHash,
        });
        if (oneClickLookup.isErr()) {
          logger().info(
            { err: oneClickLookup.error },
            "Failed user lookup for one-click unsubscribe",
          );
          return reply.status(401).send({
            message: "Unauthorized",
          });
        }

        const oneClickGroup = await db().query.subscriptionGroup.findFirst({
          where: and(
            eq(schema.subscriptionGroup.id, oneClickSubscriptionGroupId),
            eq(schema.subscriptionGroup.workspaceId, oneClickWorkspaceId),
          ),
        });
        if (!oneClickGroup) {
          return reply.status(400).send({
            message: "Invalid unsubscribe request",
          });
        }

        await updateUserSubscriptions({
          workspaceId: oneClickWorkspaceId,
          userUpdates: [
            {
              userId: oneClickLookup.value.userId,
              changes: { [oneClickGroup.id]: false },
            },
          ],
        });
        return reply.status(204).send();
      }

      // Type from schema defines w, h, i, ik as required strings
      const typedBody = body;
      const {
        w: workspaceId,
        h: hash,
        i: identifier,
        ik: identifierKey,
      } = typedBody;

      // preview notice, any flag value
      if (hasPreviewFlag(typedBody) || hasPreviewFlag(request.query)) {
        return reply
          .type("text/html")
          .send(
            renderStaticNoticePage(
              "Preview only",
              "Changes are not saved in preview.",
            ),
          );
      }

      // Build redirect URL with original params
      const redirectParams = new URLSearchParams({
        w: workspaceId,
        h: hash,
        i: identifier,
        ik: identifierKey,
      });

      const changeGroupId = typedBody.s;
      const changeSub = typedBody.sub;
      const isChange =
        typeof changeGroupId === "string" &&
        changeGroupId !== "" &&
        (changeSub === "0" || changeSub === "1");
      if (isChange) {
        redirectParams.set("s", changeGroupId);
        redirectParams.set("sub", changeSub);
      }

      // Verify user
      const userLookupResult = await lookupUserForSubscriptions({
        workspaceId,
        identifier,
        identifierKey,
        hash,
      });

      if (userLookupResult.isErr()) {
        logger().info(
          { err: userLookupResult.error },
          "Failed user lookup for subscription form submission",
        );
        return reply.status(401).send({
          message: "Unauthorized",
        });
      }

      const { userId } = userLookupResult.value;

      // Explicit subscription change
      if (isChange) {
        const targetGroup = await db().query.subscriptionGroup.findFirst({
          where: and(
            eq(schema.subscriptionGroup.id, changeGroupId),
            eq(schema.subscriptionGroup.workspaceId, workspaceId),
          ),
        });
        if (!targetGroup) {
          return reply.status(400).send({
            message: "Invalid subscription change",
          });
        }

        const changeChanges: Record<string, boolean> = {
          [targetGroup.id]: changeSub === "1",
        };

        try {
          await updateUserSubscriptions({
            workspaceId,
            userUpdates: [{ userId, changes: changeChanges }],
          });
          redirectParams.set("success", "true");
        } catch (updateError) {
          logger().error(
            { err: updateError },
            "Failed to update subscriptions",
          );
          redirectParams.set("error", "true");
        }

        return reply.redirect(
          302,
          `/api/public/subscription-management/page?${redirectParams.toString()}`,
        );
      }

      // Get all subscription groups for this workspace to determine changes
      const subscriptionGroups = await db().query.subscriptionGroup.findMany({
        where: eq(schema.subscriptionGroup.workspaceId, workspaceId),
      });

      // Build changes object from form data
      // Checkboxes that are checked will have value "true"
      // Checkboxes that are unchecked won't be in the form data at all
      const changes: Record<string, boolean> = {};
      for (const sg of subscriptionGroups) {
        const checkboxName = `sub_${sg.id}`;
        const isChecked = typedBody[checkboxName] === "true";
        changes[sg.id] = isChecked;
      }

      try {
        await updateUserSubscriptions({
          workspaceId,
          userUpdates: [
            {
              userId,
              changes,
            },
          ],
        });
        redirectParams.set("success", "true");
      } catch (error) {
        logger().error({ err: error }, "Failed to update subscriptions");
        redirectParams.set("error", "true");
      }

      return reply.redirect(
        302,
        `/api/public/subscription-management/page?${redirectParams.toString()}`,
      );
    },
  );
}
