import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import {
  DNS_OAUTH_BIND_COOKIE,
  dnsOauthCookie,
} from "backend-lib/src/dns/oauth";
import { completeDnsOauth } from "backend-lib/src/dns/oauthFlow";
import { FastifyInstance } from "fastify";
import * as contracts from "isomorphic-lib/src/publications";

// OAuth callback
// Fastify requires the async plugin contract even when registration is synchronous.
// eslint-disable-next-line @typescript-eslint/require-await
export default async function dnsOauthController(fastify: FastifyInstance) {
  const f = fastify.withTypeProvider<TypeBoxTypeProvider>();
  f.get(
    "/dns/cloudflare/oauth/callback",
    {
      schema: {
        tags: ["Publications"],
        description:
          "Cloudflare OAuth redirect target. Browser redirect only, authenticated by a single-use state, the PKCE verifier and the browser that started the flow.",
        querystring: contracts.DnsOauthCallbackQuery,
      },
    },
    async (request, reply) => {
      const { code, state, error } = request.query;
      void reply.header("Cache-Control", "no-store");
      void reply.header("Pragma", "no-cache");
      void reply.header("Referrer-Policy", "no-referrer");
      let location: string;
      try {
        const result = await completeDnsOauth({
          code,
          state,
          error,
          bind: request.cookies[DNS_OAUTH_BIND_COOKIE],
        });
        location = result.ok
          ? `${result.returnTo}?dns=connected`
          : `${result.returnTo}?dns=failed&reason=${result.reason}`;
      } catch {
        // failure redirect
        location = "/dashboard/workspace/domains?dns=failed&reason=failed";
      }
      void reply.clearCookie(DNS_OAUTH_BIND_COOKIE, dnsOauthCookie());
      return reply.redirect(302, location);
    },
  );
}
