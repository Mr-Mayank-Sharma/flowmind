import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { prisma } from "@flowmind/db";
import { parseSamlConfig, samlSpMetadata, SamlError } from "@flowmind/auth";
import { SAML_ACS_PATH, SAML_FORM_LIMIT, samlAcsUrl, stageSamlResponse } from "../lib/saml-attempt";

const formSchema = z.object({ SAMLResponse: z.string().min(1).max(174_764), RelayState: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const orgIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export async function registerSamlRoutes(server: FastifyInstance): Promise<void> {
  await server.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: SAML_FORM_LIMIT }, (_req, body, done) => {
      const params = new URLSearchParams(body as string);
      if (Array.from(params.keys()).length !== 2 || params.getAll("SAMLResponse").length !== 1 || params.getAll("RelayState").length !== 1) {
        done(Object.assign(new Error("Invalid organization sign-in form"), { statusCode: 400 })); return;
      }
      done(null, Object.fromEntries(params));
    });
    scope.post(SAML_ACS_PATH, { bodyLimit: SAML_FORM_LIMIT }, async (req, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      const form = formSchema.safeParse(req.body);
      if (req.url !== SAML_ACS_PATH || req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded" || !form.success) {
        return reply.code(400).send({ error: "Invalid organization sign-in form" });
      }
      try {
        const destination = await stageSamlResponse(form.data.RelayState, form.data.SAMLResponse, req.headers.origin);
        return reply.code(303).header("Location", destination).send();
      } catch (error) {
        if (!(error instanceof SamlError)) throw error;
        return reply.code(error.reason === "CONFIGURATION" ? 412 : 400).send({ error: "Organization sign-in request is invalid or unavailable. Restart sign in." });
      }
    });
  });
  server.get<{ Params: { orgId: string } }>("/auth/saml/metadata/:orgId", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!orgIdSchema.safeParse(req.params.orgId).success) return reply.code(404).send({ error: "Organization sign in is unavailable" });
    const org = await prisma.org.findUnique({ where: { id: req.params.orgId }, select: { samlConfig: true } });
    if (!org?.samlConfig) return reply.code(404).send({ error: "Organization sign in is unavailable" });
    try {
      parseSamlConfig(org.samlConfig);
      return reply.type("application/samlmetadata+xml").send(samlSpMetadata(req.params.orgId, samlAcsUrl()));
    } catch (error) {
      if (!(error instanceof SamlError)) throw error;
      return reply.code(412).send({ error: "Organization sign in is unavailable" });
    }
  });
}
