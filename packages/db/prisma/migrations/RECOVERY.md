# Agent status migration repair

Migration `20260927000000_remove_agent_deploying_status` originally restored the
`agents.status` default **before** converting the column to the replacement enum.
PostgreSQL rejected that conversion with error 42804 (Prisma P3018). On 2026-10-04
the statement order was corrected, with explicit approval: drop the default,
convert the column, then restore `STOPPED`. No other historical SQL changed.

## New installations

Run `prisma migrate deploy` normally. The corrected migration produces the same
intended schema. Do not use `db push` or mark this migration applied to bypass it.

## Existing installations

Back up and inspect the target database and `_prisma_migrations` before making
changes. This repair has not been executed against any existing user database.
Test recovery on a restored copy first; do not reset a non-disposable database.

- **Already completed:** the file checksum has changed. Compare the deployed SQL
  and actual enum, column type and default with the intended result before using
  migration-development tooling. Retain the original migration record/checksum
  as evidence; do not blindly rewrite migration metadata or run `migrate reset`.
  Prisma development workflows can flag a historical checksum mismatch even when
  the deployed schema is correct.
- **Failed partway:** Prisma can leave statements applied before the failing
  statement. Inspect whether `AgentStatus_old` and the new `AgentStatus` both
  exist, which enum `agents.status` uses, and its default. Do not rerun the whole
  file blindly (the rename/create statements may already have succeeded).
- **No partial changes (for example, an externally rolled-back transaction):**
  after confirming the original enum and column/default are intact, mark only
  this failed migration rolled back with `prisma migrate resolve --rolled-back
  20260927000000_remove_agent_deploying_status`, then deploy the corrected file.

For the specific partially-applied state where both enums exist and
`agents.status` still uses `AgentStatus_old`, an operator can complete the intended
conversion in a transaction after verifying all row values are valid in the new
enum and no other columns depend on the old enum:

```sql
BEGIN;
ALTER TABLE "agents" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "agents" ALTER COLUMN "status" TYPE "AgentStatus"
  USING "status"::text::"AgentStatus";
ALTER TABLE "agents" ALTER COLUMN "status" SET DEFAULT 'STOPPED';
DROP TYPE "AgentStatus_old";
COMMIT;
```

Only after verifying the result, resolve the failed migration as applied using
`prisma migrate resolve --applied 20260927000000_remove_agent_deploying_status`,
then deploy later migrations and compare the full database with `schema.prisma`.
If the inspected state differs, stop and prepare a state-specific recovery; the
SQL above is not a general-purpose repair script.

Canonical email is a separate forward migration, not another historical repair.
See [CANONICAL_EMAIL.md](./CANONICAL_EMAIL.md) for its maintenance window,
collision preflight, atomic failure behavior and operator recovery procedure.
