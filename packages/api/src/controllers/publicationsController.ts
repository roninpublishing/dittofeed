import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  createTokenConnection,
  disconnectDnsConnection,
  listDnsConnections,
  testDnsConnection,
  updateDnsConnection,
} from "backend-lib/src/dns/connections";
import {
  cloudflareOauthAvailable,
  DNS_OAUTH_BIND_COOKIE,
  dnsOauthCookie,
} from "backend-lib/src/dns/oauth";
import { startDnsOauth } from "backend-lib/src/dns/oauthFlow";
import {
  applyDnsPublish,
  listCreatedDnsRecords,
  planDnsPublish,
} from "backend-lib/src/dns/plan";
import {
  deactivatePublisherSuppression,
  getClickTrackingSettings,
  getHeldMailboxSettings,
  listHeldMailboxes,
  listNewsletterSends,
  listPublisherSuppressions,
  newsletterMailboxHash,
  releaseHeldMailbox,
  suppressHeldMailbox,
  updateClickTrackingSettings,
  updateHeldMailboxSettings,
  upsertPublisherSuppression,
} from "backend-lib/src/newsletterDelivery";
import {
  configureEspAccount,
  createSendgridSenderIdentity,
  getNewsletterDefaultSender,
  getNewsletterSendingOptions,
  getSendingInfrastructure,
  inspectSendgridAccount,
  inspectSendgridConnection,
  reassignSendgridIps,
  reconcileSendgridDomain,
  reconcileSendgridPool,
  reconcileSendgridWebhook,
  upsertNewsletterDefaultSender,
  upsertPoolBinding,
  upsertSendingIp,
  upsertSendingPool,
} from "backend-lib/src/newsletterInfrastructure";
import {
  getPublisherDeliveryHealth,
  getPublisherDeliverySummary,
} from "backend-lib/src/newsletterReporting";
import {
  adoptNewsletter,
  createNewsletter,
  createPublisher,
  getPublisherForWorkspace,
  getPublisherOverview,
  listNewsletters,
  operatePublicationContacts,
  requirePublisherAccess,
  searchPublicationContacts,
  updateNewsletter,
} from "backend-lib/src/newsletters";
import { NewsletterInfrastructureError } from "backend-lib/src/newsletterSendgrid";
import {
  configureNewsletterTrackingDomain,
  getNewsletterTrackingDomains,
  NewsletterTrackingError,
  provisionNewsletterTrackingDomain,
  verifyNewsletterTrackingDomain,
} from "backend-lib/src/newsletterTracking";
import {
  getPublisherSettings,
  ProviderChangeCaller,
  setManagerProviderWrites,
  setProviderWrites,
} from "backend-lib/src/providerChange";
import {
  applyProviderSettings,
  getProviderSettings,
  planProviderSettings,
} from "backend-lib/src/providerSettings";
import {
  planWebhookMode,
  setWebhookMode,
} from "backend-lib/src/providerWebhooks";
import {
  deletePublicationAutomation,
  listPublicationAutomationActions,
  listPublicationAutomationOptions,
  listPublicationAutomations,
  upsertPublicationAutomation,
} from "backend-lib/src/publicationAutomations";
import { listPublisherAudit } from "backend-lib/src/publisherAudit";
import {
  getFairnessSettings,
  putFairnessSettings,
} from "backend-lib/src/routing/fairness";
import {
  getFleet,
  setFleetState,
  setTruckState,
} from "backend-lib/src/routing/fleet";
import {
  getDomainMatrix,
  getNewsletterEligibility,
} from "backend-lib/src/routing/matrix";
import {
  deleteScopePolicy,
  listScopePolicies,
  putScopePolicy,
} from "backend-lib/src/routing/scopes";
import { previewRoute } from "backend-lib/src/routing/select";
import {
  getRoutingPolicies,
  putRoutingPolicy,
} from "backend-lib/src/routing/store";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as contracts from "isomorphic-lib/src/publications";

async function respond(
  reply: FastifyReply,
  action: () => Promise<unknown>,
  providerFailure = false,
) {
  try {
    return reply.send({ data: await action() });
  } catch (error) {
    if (error instanceof NewsletterTrackingError && error.statusCode === 502) {
      return reply.status(502).send({
        code: "tracking_provider_failed",
        message: "tracking provider failed",
      });
    }
    // gated provider failures
    if (
      providerFailure &&
      error instanceof NewsletterInfrastructureError &&
      error.statusCode === 502 &&
      /^[a-zA-Z0-9_]+$/.test(error.code)
    ) {
      return reply
        .status(502)
        .send({ code: error.code, message: error.code.replace(/_/g, " ") });
    }
    if (
      error instanceof Error &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    ) {
      const code =
        "code" in error &&
        typeof error.code === "string" &&
        /^[a-zA-Z0-9_]+$/.test(error.code)
          ? error.code
          : "publication_operation_rejected";
      return reply
        .status(error.statusCode)
        .send({ code, message: code.replace(/_/g, " ") });
    }
    // Provider errors can contain credentials, recipient data, or raw request bodies.
    return reply.status(500).send({
      code: "publication_operation_failed",
      message: "Publication operation failed",
    });
  }
}

const response = {
  200: contracts.PublicationResponse,
  400: contracts.PublicationErrorResponse,
  403: contracts.PublicationErrorResponse,
  404: contracts.PublicationErrorResponse,
  409: contracts.PublicationErrorResponse,
  422: contracts.PublicationErrorResponse,
  500: contracts.PublicationErrorResponse,
};
const base = { tags: ["Publications"], response };
async function publisher(workspaceId: string) {
  await requirePublisherAccess(workspaceId, workspaceId);
  return workspaceId;
}

async function trackingPublisher(
  request: FastifyRequest,
  workspaceId: string,
  mutation = false,
) {
  const { requestContext }: Partial<Pick<FastifyRequest, "requestContext">> =
    request;
  const context = requestContext.get("workspace");
  if (context && context.id !== workspaceId)
    throw new NewsletterTrackingError(403, "publisher_access_required");
  // Bearer callers pass the shared workspace/scopes preHandler; browser sessions
  // additionally carry member roles from the authenticated request context.
  if (mutation && requestContext.get("member")) {
    const roles = requestContext.get("memberRoles") ?? [];
    if (
      !roles.some(
        (role) =>
          role.workspaceId === workspaceId &&
          ["Admin", "WorkspaceManager"].includes(role.role),
      )
    ) {
      throw new NewsletterTrackingError(403, "publisher_management_required");
    }
  }
  return publisher(workspaceId);
}

function heldMailboxActor(request: FastifyRequest): string {
  if (request.adminApiKeyId) return `api-key:${request.adminApiKeyId}`;
  const memberId = request.requestContext.get("member")?.id;
  return memberId ? `member:${memberId}` : "unknown";
}

function providerCaller(
  request: FastifyRequest,
  workspaceId: string,
): ProviderChangeCaller {
  const { requestContext } = request;
  return {
    actor: heldMailboxActor(request),
    hasMember: !!requestContext.get("member"),
    viaKey: !!request.adminApiKeyId,
    roles: (requestContext.get("memberRoles") ?? [])
      .filter((role) => role.workspaceId === workspaceId)
      .map((role) => role.role),
  };
}

/** Registered identically for browser sessions and scoped workspace bearer keys. */
// Fastify requires the async plugin contract even when registration is synchronous.
// eslint-disable-next-line @typescript-eslint/require-await
export default async function publicationsController(fastify: FastifyInstance) {
  const f = fastify.withTypeProvider<TypeBoxTypeProvider>();
  f.get(
    "/context",
    {
      schema: {
        ...base,
        description:
          "Resolve the current workspace's publisher without exposing sibling records.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => ({
        publisherId: await getPublisherForWorkspace(request.query.workspaceId),
        workspaceId: request.query.workspaceId,
      })),
  );
  const trackingBase = {
    ...base,
    response: {
      ...response,
      200: contracts.NewsletterTrackingResponse,
      502: contracts.PublicationErrorResponse,
    },
  };
  f.get(
    "/tracking-domains",
    {
      schema: {
        ...trackingBase,
        description:
          "Read per-newsletter current and historical branded tracking hosts. Never returns provider credentials.",
        querystring: contracts.NewsletterTrackingQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getNewsletterTrackingDomains(
          await trackingPublisher(request, request.query.workspaceId),
          request.query.newsletterId,
        ),
      ),
  );
  f.put(
    "/tracking-domains",
    {
      schema: {
        ...trackingBase,
        description:
          "Select dt.<newsletter-domain> locally as pending. Does not call Cloudflare or DNS.",
        body: contracts.ConfigureNewsletterTrackingRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return configureNewsletterTrackingDomain({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
        });
      }),
  );
  f.post(
    "/tracking-domains/provision",
    {
      schema: {
        ...trackingBase,
        description:
          "Explicitly adopt or create an exact Cloudflare for SaaS custom hostname behind the default-closed provisioning gate. TXT validation only; no email.",
        body: contracts.NewsletterTrackingOperationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return provisionNewsletterTrackingDomain({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
        });
      }),
  );
  f.post(
    "/tracking-domains/verify",
    {
      schema: {
        ...trackingBase,
        description:
          "Read-only Cloudflare and DNS inspection. Requires active hostname, active TLS, and a direct DNS-only CNAME. Proxied or flattened DNS cannot verify as a direct CNAME.",
        body: contracts.NewsletterTrackingOperationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return verifyNewsletterTrackingDomain({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
        });
      }),
  );
  f.post(
    "/publisher",
    {
      schema: {
        ...base,
        description:
          "Create a separate workspace for a signed-in manager, or explicitly opt an eligible existing workspace into management. Never migrates contacts or calls providers.",
        body: contracts.CreatePublisherRequest,
      },
    },
    async (request, reply) =>
      respond(reply, () =>
        createPublisher({
          ...request.body,
          memberId:
            request.apiKeyAccountPrincipal?.ownerMemberId ??
            request.requestContext.get("member")?.id,
          principal: request.adminApiKeyId
            ? request.apiKeyAccountPrincipal
            : request.googleAccountPrincipal,
        }),
      ),
  );
  f.get(
    "/",
    {
      schema: {
        ...base,
        description:
          "List independent publications belonging to this publisher.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        listNewsletters(await publisher(request.query.workspaceId)),
      ),
  );
  f.post(
    "/",
    {
      schema: {
        ...base,
        description:
          "Create an independent newsletter child workspace and native subscription group. Does not provision or send externally.",
        body: contracts.CreateNewsletterRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return createNewsletter({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/adopt",
    {
      schema: {
        ...base,
        description:
          "Explicitly adopt an existing workspace as a newsletter. Live-contact migration is a release gate; no contacts are copied or merged.",
        body: Type.Composite([
          contracts.AdoptNewsletterRequest,
          Type.Object({
            subscriptionGroupId: Type.Optional(Type.String({ format: "uuid" })),
          }),
        ]),
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, newsletterId, ...body } = request.body;
        return adoptNewsletter({
          ...body,
          workspaceId: newsletterId,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.patch(
    "/",
    {
      schema: {
        ...base,
        description:
          "Update a newsletter's name or pause/activate it without changing its subscriber identity or sending route.",
        body: Type.Object(
          {
            workspaceId: Type.String({ format: "uuid" }),
            newsletterId: Type.String({ format: "uuid" }),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            status: Type.Optional(
              Type.Union([
                Type.Literal("draft"),
                Type.Literal("active"),
                Type.Literal("paused"),
              ]),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return updateNewsletter({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/overview",
    {
      schema: {
        ...base,
        description:
          "Combined publication reporting. Subscription records and matched mailboxes are not unique-person counts.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getPublisherOverview(await publisher(request.query.workspaceId)),
      ),
  );
  f.post(
    "/contacts/search",
    {
      schema: {
        ...base,
        description:
          "Search independent newsletter contacts with publication/contact composite identities; never merge profiles.",
        body: contracts.PublicationSearchRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return searchPublicationContacts({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/contacts/operations",
    {
      schema: {
        ...base,
        description:
          "Perform an explicit subscription operation across selected publication contacts. Does not synchronize profiles or clear publisher suppression.",
        body: contracts.PublicationContactOperationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return operatePublicationContacts({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/sending-options",
    {
      schema: {
        ...base,
        querystring: contracts.SendingOptionsQuery,
        description:
          "Read redacted send-time ESP choices and optional defaults for the authorized newsletter.",
      },
    },
    async (request, reply) =>
      respond(reply, () =>
        getNewsletterSendingOptions(request.query.workspaceId),
      ),
  );
  f.get(
    "/infrastructure",
    {
      schema: {
        ...base,
        description:
          "Read independent ESP accounts and their resources. Never returns stored keys.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getSendingInfrastructure(await publisher(request.query.workspaceId)),
      ),
  );
  f.put(
    "/infrastructure/accounts",
    {
      schema: {
        ...base,
        description:
          "Register or edit one independent ESP account (SendGrid or Telnyx) locally. Keys are write-only; no subuser or provider resource is provisioned.",
        body: contracts.ConfigureEspAccountRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return configureEspAccount(
          { ...body, publisherId: await publisher(workspaceId) },
          heldMailboxActor(request),
        );
      }),
  );
  f.post(
    "/infrastructure/accounts/inspect",
    {
      schema: {
        ...base,
        description:
          "Read-only account-scoped provider inspection; persist verified sender, credential and signed-webhook readiness.",
        body: contracts.InspectSendgridAccountRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return inspectSendgridAccount({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/infrastructure/connections/inspect",
    {
      schema: {
        ...base,
        description:
          "Read-only inspection and reconciliation of a connection's existing subuser, keys, domains, webhooks, and pool assignments.",
        body: contracts.ConnectionOperationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return inspectSendgridConnection({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/infrastructure/domains",
    {
      schema: {
        ...base,
        description:
          "Reconcile authenticated domain and DNS status; create missing authentication only behind the provider-write gate.",
        body: contracts.SendgridDomainRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return reconcileSendgridDomain({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/infrastructure/senders",
    {
      schema: {
        ...base,
        description:
          "Reconcile a verified sender identity. Sending a verification email requires this explicit action and the provider-write gate.",
        body: contracts.SendgridSenderRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return createSendgridSenderIdentity({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/infrastructure/webhooks",
    {
      schema: {
        ...base,
        description:
          "Reconcile the connection-specific signed webhook and verification keys, retaining keys needed for in-flight sends.",
        body: contracts.ConnectionOperationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return reconcileSendgridWebhook({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/ips",
    {
      schema: {
        ...base,
        description:
          "Register an existing physical IP and configure the shared admission/warm-up budget. Does not purchase or assign provider IPs.",
        body: contracts.SendingIpRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertSendingIp({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/pools",
    {
      schema: {
        ...base,
        description:
          "Manage a logical pool of registered physical IPs independently of newsletter identity.",
        body: contracts.SendingPoolRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertSendingPool({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/pool-bindings",
    {
      schema: {
        ...base,
        description:
          "Register an account-specific SendGrid pool binding; validate its concrete IP membership before use.",
        body: contracts.PoolBindingRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertPoolBinding({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/infrastructure/pool-bindings/reconcile",
    {
      schema: {
        ...base,
        description:
          "Reconcile the provider pool behind its release gate without silently changing newsletter identity.",
        body: contracts.PoolBindingRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return reconcileSendgridPool({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/infrastructure/routing",
    {
      schema: {
        ...base,
        description:
          "Read the workspace default routing policy, the optional newsletter override with its effective entries and where each came from, and the fairness settings. An entry is an ESP account plus a lane (automatic, one pool or one IP).",
        querystring: contracts.RoutingQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const publisherId = await publisher(request.query.workspaceId);
        const input = { publisherId, newsletterId: request.query.newsletterId };
        return {
          ...(await getRoutingPolicies(input)),
          fairness: await getFairnessSettings(input),
        };
      }),
  );
  f.put(
    "/infrastructure/routing",
    {
      schema: {
        ...base,
        description:
          "Replace the workspace default routing policy, or with newsletterId that newsletter's override (inherit, exclude, replace, tier and weight overrides per entry). Selection is by priority tier, then weighted rendezvous hashing per recipient; a send-level pin wins over both. Audited; never sends mail.",
        body: contracts.RoutingPolicyRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return putRoutingPolicy({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.post(
    "/infrastructure/routing/preview",
    {
      schema: {
        ...base,
        description:
          "Rank the effective routes for a newsletter, optionally for one mailbox (hashed server-side, never stored or returned), with the reason each route is unavailable. Local reads only: no provider call, no reservation, no send.",
        body: contracts.RoutingPreviewRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, mailbox, mailboxHash, ...body } = request.body;
        return previewRoute({
          ...body,
          mailboxHash: mailbox ? newsletterMailboxHash(mailbox) : mailboxHash,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/infrastructure/default-sender",
    {
      schema: {
        ...base,
        description:
          "Read a newsletter default sender (From) that prefills new email templates.",
        querystring: contracts.NewsletterDefaultSenderQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...query } = request.query;
        return getNewsletterDefaultSender({
          ...query,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/default-sender",
    {
      schema: {
        ...base,
        description:
          "Set or clear a newsletter default sender (Name <address> or a plain address). Needs no email provider.",
        body: contracts.NewsletterDefaultSenderRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertNewsletterDefaultSender({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/routing/fairness",
    {
      schema: {
        ...base,
        description:
          "Set optional fairness across newsletters sharing capacity: a per-newsletter capacity share (percent of each IP window) and a claim priority (lower first). Off by default, which is first come, first served. Omit newsletterId for the workspace setting, which needs enabled, share and priority; with newsletterId, an omitted field inherits. Audited.",
        body: contracts.RoutingFairnessRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, enabled, share, priority, ...body } = request.body;
        return putFairnessSettings({
          ...body,
          enabled: enabled ?? null,
          share: share ?? null,
          priority: priority ?? null,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.get(
    "/infrastructure/fleet",
    {
      schema: {
        ...base,
        description:
          "List every ESP account with its operator state, readiness snapshot, circuit state, active deferral, recent fault counts, tightest capacity headroom (null when unknown) and 24 hour attempt counts. One aggregated read: no provider call.",
        querystring: contracts.FleetQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getFleet(await publisher(request.query.workspaceId)),
      ),
  );
  f.get(
    "/infrastructure/domains/matrix",
    {
      schema: {
        ...base,
        description:
          "Read the From domain by ESP account matrix: for every domain in use by a newsletter or known to an account, each account's authorization state (verified, pending, failed, missing or not applicable) from its last stored inspection with the check time, whether the account is eligible for that From and the first blocker (sandbox, paused, draining or retired, closed release gate, stale or failed readiness, open circuit or deferral, restricted Telnyx shared domain), the newsletters using the domain and read-only DMARC. One aggregated local read: no provider call.",
        querystring: contracts.DomainMatrixQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getDomainMatrix(await publisher(request.query.workspaceId)),
      ),
  );
  f.get(
    "/infrastructure/routing/eligibility",
    {
      schema: {
        ...base,
        description:
          "List the routes of a newsletter's effective routing policy that can carry its From, per From domain (observed in its sends over 90 days, or the given senderDomain), with the blocker of each route that cannot. Uses the same eligibility rules as the claim. Local reads only: no provider call.",
        querystring: contracts.RoutingEligibilityQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...query } = request.query;
        return getNewsletterEligibility({
          ...query,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.put(
    "/infrastructure/accounts/state",
    {
      schema: {
        ...base,
        description:
          "Set one ESP account to active, paused, draining or retired. Paused and draining accounts take no new claims and queued mail routes around them; in-flight attempts finish. Audited; never sends mail.",
        body: contracts.TruckStateRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return setTruckState({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.put(
    "/infrastructure/fleet/state",
    {
      schema: {
        ...base,
        description:
          "Pause every active ESP account of the workspace, or resume the accounts a previous pause_all paused (accounts paused individually stay paused). One audit entry lists the affected accounts; never sends mail.",
        body: contracts.FleetStateRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return setFleetState({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.get(
    "/infrastructure/capacity/scopes",
    {
      schema: {
        ...base,
        description:
          "List the account and domain capacity policies of the workspace, optionally for one ESP account, with status, limits, warm-up schedule, effective limits and usage in the current UTC hour and day. An account or domain without a policy is not capacity-limited at that scope; physical IP limits apply separately.",
        querystring: contracts.CapacityScopesQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        listScopePolicies(await publisher(request.query.workspaceId), {
          accountId: request.query.accountId,
        }),
      ),
  );
  f.put(
    "/infrastructure/capacity/scopes",
    {
      schema: {
        ...base,
        description:
          "Create or update one account or domain capacity policy (hourly and daily limits in UTC windows, optional warm-up schedule). A new policy is paused and never admits until set active; omitted status and warm-up fields keep their stored values. A send is charged to every scope that has a policy, all or nothing. Audited; never sends mail.",
        body: contracts.CapacityScopePolicyRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return putScopePolicy({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.delete(
    "/infrastructure/capacity/scopes",
    {
      schema: {
        ...base,
        description:
          "Delete one account or domain capacity policy with its budgets and usage in one transaction; the scope returns to no limit (physical IP limits still apply). Destructive and audited; never sends mail.",
        querystring: contracts.CapacityScopeDeleteQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.query;
        return deleteScopePolicy({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  const changeBase = {
    ...base,
    response: { ...response, 502: contracts.PublicationErrorResponse },
  };
  f.get(
    "/infrastructure/accounts/settings",
    {
      schema: {
        ...changeBase,
        description:
          "Read the account-wide settings of one ESP account straight from the provider: tracking defaults, event webhooks (SendGrid), domain status with read-only DMARC and inbound state (Telnyx), webhook state per domain, the provider-writes gate, the webhook mode and whether the caller may change provider settings. Reads only; never returns keys.",
        querystring: contracts.ProviderSettingsQuery,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, accountId } = request.query;
          return getProviderSettings({
            publisherId: await trackingPublisher(request, workspaceId),
            accountId,
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/accounts/settings/plan",
    {
      schema: {
        ...changeBase,
        description:
          "Plan provider setting changes without writing anything: reads the provider, returns each old to new value, warnings and a planHash. DMARC and inbound routing are read-only and never accepted.",
        body: contracts.ProviderSettingsPlanRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          return planProviderSettings({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.put(
    "/infrastructure/accounts/settings",
    {
      schema: {
        ...changeBase,
        description:
          "Apply a confirmed provider settings plan. Requires confirm=true and the planHash (409 plan_stale when the provider or account changed), provider writes switched on for the account, and an Admin or a WorkspaceManager while manager provider changes are permitted. Audited before the provider call and again with the result. Never changes how Dittofeed newsletters are sent.",
        body: contracts.ProviderSettingsApplyRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, confirm: _confirm, ...body } = request.body;
          return applyProviderSettings({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.put(
    "/infrastructure/accounts/provider-writes",
    {
      schema: {
        ...changeBase,
        description:
          "Switch provider writes on or off for one ESP account (confirm=true). An Admin, or a WorkspaceManager while manager provider changes are permitted. Audited; cannot be switched off while the webhook mode is automatic.",
        body: contracts.ProviderWritesRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, accountId, enabled } = request.body;
          return setProviderWrites({
            publisherId: await trackingPublisher(request, workspaceId),
            accountId,
            enabled,
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/accounts/webhook-mode/plan",
    {
      schema: {
        ...changeBase,
        description:
          "Plan a webhook management mode change without writing: the provider webhooks automatic mode would create or update, foreign webhooks it leaves alone, preconditions, the provider-writes change and a planHash. Switching to manual needs no provider call.",
        body: contracts.WebhookModePlanRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          return planWebhookMode({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.put(
    "/infrastructure/accounts/webhook-mode",
    {
      schema: {
        ...changeBase,
        description:
          "Switch an ESP account between manual and automatic webhook management (confirm=true and the planHash). Automatic also switches provider writes on in the same transaction; manual switches them off only when automatic mode switched them on. Provider webhooks are created after the commit and a failed sync stays visible on the account. An Admin, or a WorkspaceManager while manager provider changes are permitted. Audited.",
        body: contracts.WebhookModeRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, accountId, mode, planHash } = request.body;
          return setWebhookMode({
            publisherId: await trackingPublisher(request, workspaceId),
            accountId,
            mode,
            planHash,
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.get(
    "/infrastructure/publisher-settings",
    {
      schema: {
        ...base,
        description:
          "Read whether WorkspaceManagers may change provider settings (managerProviderWrites) and whether the caller may change providers or this permission.",
        querystring: contracts.PublisherSettingsQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId } = request.query;
        return getPublisherSettings(
          await trackingPublisher(request, workspaceId),
          providerCaller(request, workspaceId),
        );
      }),
  );
  f.put(
    "/infrastructure/publisher-settings",
    {
      schema: {
        ...base,
        description:
          "Admin only: allow or forbid WorkspaceManagers from changing provider settings, provider writes and webhook mode (confirm=true). On by default. Audited.",
        body: contracts.PublisherSettingsRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, managerProviderWrites } = request.body;
        return setManagerProviderWrites({
          publisherId: await trackingPublisher(request, workspaceId),
          enabled: managerProviderWrites,
          caller: providerCaller(request, workspaceId),
        });
      }),
  );
  f.get(
    "/infrastructure/dns/connections",
    {
      schema: {
        ...changeBase,
        description:
          "List the workspace's DNS provider connections (Cloudflare): name, method, account, last 4 characters, status, who connected it, whether OAuth is offered by this server and whether the caller may change connections. Never returns credentials.",
        querystring: contracts.DnsConnectionsQuery,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId } = request.query;
          return listDnsConnections(
            await trackingPublisher(request, workspaceId),
            providerCaller(request, workspaceId),
            cloudflareOauthAvailable(),
          );
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/dns/connections",
    {
      schema: {
        ...changeBase,
        description:
          "Connect a Cloudflare account with an API token (needs Account: Read, Zone: Read and DNS: Edit). The token is validated against Cloudflare before it is saved, stored encrypted and never returned. An Admin, or a WorkspaceManager while manager provider changes are permitted. Audited.",
        body: contracts.DnsConnectionRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          return createTokenConnection({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.put(
    "/infrastructure/dns/connections",
    {
      schema: {
        ...changeBase,
        description:
          "Rename a DNS connection, switch its Cloudflare account (must be visible to its credentials) or replace its API token. Same permissions as connecting. Audited.",
        body: contracts.DnsConnectionUpdateRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          return updateDnsConnection({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/dns/connections/test",
    {
      schema: {
        ...changeBase,
        description:
          "Test one DNS connection without changing DNS: are the credentials live, which accounts are visible, is the selected account visible and how many zones can be read. A rejected credential marks the connection as needing a reconnect.",
        body: contracts.DnsConnectionTestRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, connectionId } = request.body;
          return testDnsConnection({
            publisherId: await trackingPublisher(request, workspaceId, true),
            connectionId,
          });
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/dns/connections/disconnect",
    {
      schema: {
        ...changeBase,
        description:
          "Disconnect a DNS connection (confirm=true): its stored credentials are deleted. DNS records already published stay in place. Same permissions as connecting. Audited.",
        body: contracts.DnsConnectionDisconnectRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, connectionId } = request.body;
          return disconnectDnsConnection({
            publisherId: await trackingPublisher(request, workspaceId),
            connectionId,
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/dns/oauth/start",
    {
      schema: {
        ...changeBase,
        description:
          "Start Connect with Cloudflare (authorization code with PKCE). Returns the Cloudflare authorization URL; open it in a browser to grant access, and the connection is saved when Cloudflare redirects back. Pass name for a new connection or connectionId to reconnect one. Only available when the server has a Cloudflare OAuth client configured. Same permissions as connecting.",
        body: contracts.DnsOauthStartRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          const { bind, ...started } = await startDnsOauth({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
            caller: providerCaller(request, workspaceId),
          });
          if (bind) {
            void reply.setCookie(DNS_OAUTH_BIND_COOKIE, bind, dnsOauthCookie());
          }
          return started;
        },
        true,
      ),
  );
  f.post(
    "/infrastructure/dns/plan",
    {
      schema: {
        ...changeBase,
        description:
          "Plan DNS publishing for a domain, a tracking domain or one ESP account domain without writing: collects the records Dittofeed needs, finds the covering Cloudflare zone across all connections, reads the current records and returns create, update, unchanged or blocked per record with a planHash. When several connections cover the zone the plan asks for connectionId. MX and DMARC are never written; SPF is merged into the existing record; nothing is ever deleted.",
        body: contracts.DnsPlanRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, ...body } = request.body;
          return planDnsPublish({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId, true),
          });
        },
        true,
      ),
  );
  f.put(
    "/infrastructure/dns",
    {
      schema: {
        ...changeBase,
        description:
          "Apply a confirmed DNS plan (confirm=true and the planHash; 409 plan_stale when the zone or inputs changed, 409 connection_required when several connections cover the zone). Writes only created and updated records: CNAMEs are DNS-only, TXT values are added when missing, an existing SPF record gets the needed include merged in. Audited before the first write and again with the result. An Admin, or a WorkspaceManager while manager provider changes are permitted.",
        body: contracts.DnsApplyRequest,
      },
    },
    async (request, reply) =>
      respond(
        reply,
        async () => {
          const { workspaceId, confirm: _confirm, ...body } = request.body;
          return applyDnsPublish({
            ...body,
            publisherId: await trackingPublisher(request, workspaceId),
            caller: providerCaller(request, workspaceId),
          });
        },
        true,
      ),
  );
  f.get(
    "/infrastructure/dns/records",
    {
      schema: {
        ...changeBase,
        description:
          "List the DNS records this integration created (newest first, at most 200), with the connection, zone, type, name and content.",
        querystring: contracts.DnsRecordsQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, connectionId } = request.query;
        return listCreatedDnsRecords(
          await trackingPublisher(request, workspaceId),
          connectionId,
        );
      }),
  );
  f.post(
    "/infrastructure/ip-reassignment",
    {
      schema: {
        ...base,
        description:
          "Explicitly reassign provider IPs. Requires provider-write and IP-reassignment release gates plus confirm=true; never purchases capacity.",
        body: contracts.ReassignSendgridIpsRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return reassignSendgridIps({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/suppressions",
    {
      schema: {
        ...base,
        description:
          "Read a bounded page of publisher suppression controls without exposing a master subscriber profile.",
        querystring: contracts.PublisherSuppressionQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...options } = request.query;
        return listPublisherSuppressions(await publisher(workspaceId), options);
      }),
  );
  f.post(
    "/suppressions/search",
    {
      schema: {
        ...base,
        description:
          "Find publisher blocks for a mailbox without placing its email in a URL. Does not modify suppression.",
        body: contracts.PublisherSuppressionSearchRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...options } = request.body;
        return listPublisherSuppressions(await publisher(workspaceId), options);
      }),
  );
  f.put(
    "/suppressions",
    {
      schema: {
        ...base,
        description:
          "Block a mailbox publisher-wide with an audited reason. Newsletter unsubscribe remains independent.",
        body: contracts.PublisherSuppressionRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertPublisherSuppression({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.post(
    "/suppressions/deactivate",
    {
      schema: {
        ...base,
        description:
          "Explicitly deactivate a publisher suppression. Newsletter resubscription never performs this operation implicitly.",
        body: contracts.DeactivatePublisherSuppressionRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return deactivatePublisherSuppression({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/held-mailboxes",
    {
      schema: {
        ...base,
        description:
          "List mailboxes held by an unresolved negative provider receipt (failed, unmatched within one hour, or pending) with masked address, newsletter, reason, held-since time and receipt status.",
        querystring: contracts.HeldMailboxQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...options } = request.query;
        return listHeldMailboxes(await publisher(workspaceId), options);
      }),
  );
  f.post(
    "/held-mailboxes/release",
    {
      schema: {
        ...base,
        description:
          "Lift the send fence for one held receipt so queued mail to the mailbox may go out. Marks the receipt resolved by the operator; a still-processing receipt continues to apply its consent change.",
        body: contracts.HeldMailboxActionRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, receiptId } = request.body;
        return releaseHeldMailbox({
          publisherId: await trackingPublisher(request, workspaceId, true),
          receiptId,
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.post(
    "/held-mailboxes/suppress",
    {
      schema: {
        ...base,
        description:
          "Add a manual publisher suppression for one held receipt's mailbox, ending its queued mail through the suppression check. Marks the receipt resolved by the operator.",
        body: contracts.HeldMailboxActionRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, receiptId } = request.body;
        return suppressHeldMailbox({
          publisherId: await trackingPublisher(request, workspaceId, true),
          receiptId,
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.get(
    "/held-mailboxes/settings",
    {
      schema: {
        ...base,
        description:
          "Read the workspace default and per-newsletter overrides for automatic handling of held mailboxes. A null newsletter value inherits the workspace default.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getHeldMailboxSettings(await publisher(request.query.workspaceId)),
      ),
  );
  f.put(
    "/held-mailboxes/settings",
    {
      schema: {
        ...base,
        description:
          "Set automatic handling of held mailboxes: off (default), suppress after N hours, or release after N hours. Omit newsletterId for the workspace default; with newsletterId, null mode or hours inherits the default.",
        body: contracts.HeldMailboxSettingsRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return updateHeldMailboxSettings({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.get(
    "/click-tracking/settings",
    {
      schema: {
        ...base,
        description:
          "Read the workspace click tracking mode and per-newsletter overrides. A null workspace mode means each SendGrid account's own setting applies; a null newsletter value inherits the workspace mode.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getClickTrackingSettings(await publisher(request.query.workspaceId)),
      ),
  );
  f.put(
    "/click-tracking/settings",
    {
      schema: {
        ...base,
        description:
          "Set click tracking for every email: off, or provider (links rewritten by the sending provider). Omit newsletterId for the workspace mode, which cannot be set back to null; with newsletterId, null mode inherits the workspace mode.",
        body: contracts.ClickTrackingSettingsRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return updateClickTrackingSettings({
          ...body,
          publisherId: await trackingPublisher(request, workspaceId, true),
          actor: heldMailboxActor(request),
        });
      }),
  );
  f.get(
    "/history",
    {
      schema: {
        ...base,
        description:
          "Read the publisher change history, newest first: actor, action, target and previous and next values. Filter by newsletterId or action prefix; page with the before cursor from nextCursor. Never contains mailbox addresses.",
        querystring: contracts.PublisherHistoryQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...options } = request.query;
        return listPublisherAudit(
          await trackingPublisher(request, workspaceId, true),
          options,
        );
      }),
  );
  f.get(
    "/automations",
    {
      schema: {
        ...base,
        description:
          "List explicit cross-publication rules, not implicit profile synchronization.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        listPublicationAutomations(await publisher(request.query.workspaceId)),
      ),
  );
  f.get(
    "/automations/options",
    {
      schema: {
        ...base,
        description:
          "Read eligible native welcome journeys for owned newsletter automation actions.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        listPublicationAutomationOptions(
          await publisher(request.query.workspaceId),
        ),
      ),
  );
  f.put(
    "/automations",
    {
      schema: {
        ...base,
        description:
          "Configure source events/link/conditions, field mappings, destination subscriber creation, consent-aware subscription, and welcome-journey entry. Once-per-subscriber is the default.",
        body: contracts.PublicationAutomationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return upsertPublicationAutomation({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.delete(
    "/automations",
    {
      schema: {
        ...base,
        description:
          "Retire a cross-publication rule while retaining its action history.",
        body: contracts.DeletePublicationAutomationRequest,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ...body } = request.body;
        return deletePublicationAutomation({
          ...body,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/automations/actions",
    {
      schema: {
        ...base,
        description:
          "Read auditable source/result actions and deduplication outcomes for publication automations.",
        querystring: contracts.PublicationHistoryQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const {
          workspaceId,
          newsletterId: _newsletterId,
          ...query
        } = request.query;
        return listPublicationAutomationActions({
          ...query,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/sends",
    {
      schema: {
        ...base,
        description:
          "Inspect queued/accepted/unknown/rejected sends with their pinned newsletter and route. Unknown acceptance requires reconciliation, never blind resend.",
        querystring: contracts.PublicationHistoryQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, ruleId: _ruleId, ...query } = request.query;
        return listNewsletterSends({
          ...query,
          publisherId: await publisher(workspaceId),
        });
      }),
  );
  f.get(
    "/delivery-summary",
    {
      schema: {
        ...base,
        description:
          "Read lightweight workspace delivery totals without infrastructure or cohort details.",
        querystring: contracts.PublisherQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () =>
        getPublisherDeliverySummary(request.query.workspaceId),
      ),
  );
  f.get(
    "/delivery-health",
    {
      schema: {
        ...base,
        description:
          "Inspect scoped historical delivery observations, conservative shared-IP admission budgets and account and domain capacity policies. Optional periodStart and periodEnd (ISO date-times, default the last 30 days, at most 366 days). With includeTrucks=true it adds a per ESP account and per newsletter breakdown from the attempt ledger (accepted, refused, deferred, failed over, failed, unknown) with provider outcomes attributed to the accepting account.",
        querystring: contracts.DeliveryHealthQuery,
      },
    },
    async (request, reply) =>
      respond(reply, async () => {
        const { workspaceId, accountId, periodStart, periodEnd, includeTrucks } =
          request.query;
        return getPublisherDeliveryHealth(
          await publisher(workspaceId),
          accountId,
          {
            ...(periodStart ? { periodStart: new Date(periodStart) } : {}),
            ...(periodEnd ? { periodEnd: new Date(periodEnd) } : {}),
            trucks: includeTrucks === true,
          },
        );
      }),
  );
}
