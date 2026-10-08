import { readFileSync } from "node:fs"
import { parse } from "dotenv"

const environment = parse(readFileSync(new URL("../../../../e2e/.env.example", import.meta.url)))
const database = new URL(environment.DATABASE_URL ?? "")
if (database.hostname !== "127.0.0.1" || database.port !== "55321" || database.pathname !== "/flowmind_test") {
  throw new Error("Integration tests require the isolated flowmind_test database on 127.0.0.1:55321")
}

for (const key of Object.keys(process.env)) {
  if (/(_KEY|_SECRET|_TOKEN|^SMTP_|^STRIPE_|^SENTRY_)/.test(key)) process.env[key] = ""
}
Object.assign(process.env, environment)
