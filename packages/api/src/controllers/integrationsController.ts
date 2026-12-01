import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import backendConfig from "backend-lib/src/config";
import { HUBSPOT_INTEGRATION } from "backend-lib/src/constants";
import { upsertIntegration } from "backend-lib/src/integrations";
import {
  BaseMessageResponse,
  IntegrationResource,
  UpsertIntegrationResource,
} from "backend-lib/src/types";
import { FastifyInstance } from "fastify";

// eslint-disable-next-line @typescript-eslint/require-await
export default async function integrationsController(fastify: FastifyInstance) {
  fastify.withTypeProvider<TypeBoxTypeProvider>().put(
    "/",
    {
      schema: {
        description: "Create or update an integration.",
        tags: ["Integrations"],
        body: UpsertIntegrationResource,
        response: {
          200: IntegrationResource,
          404: BaseMessageResponse,
        },
      },
    },
    async (request, reply) => {
      // hubspot flag
      if (
        request.body.name === HUBSPOT_INTEGRATION &&
        !backendConfig().hubspotEnabled
      ) {
        return reply.status(404).send({ message: "Integration not found" });
      }
      const integration = await upsertIntegration(request.body);
      return reply.status(200).send(integration);
    },
  );
}
