import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";
import { allowedBrowserOrigin, appOrigin } from "../lib/browser-auth";
import { SAML_ACS_PATH } from "../lib/saml-attempt";

export async function registerBrowserSecurity(server: FastifyInstance): Promise<void> {
  appOrigin();
  server.addHook("onRequest", async (req, reply) => {
    if (req.method === "POST" && req.url === SAML_ACS_PATH && req.headers["content-type"]?.split(";")[0] === "application/x-www-form-urlencoded") return;
    if (req.headers.origin && !allowedBrowserOrigin(req.headers.origin)) {
      return reply.code(403).send({ error: "Origin is not allowed" });
    }
  });
  await server.register(cors, {
    origin: (origin, callback) => callback(null, !!origin && allowedBrowserOrigin(origin)),
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-FlowMind-Client"],
  });
}
