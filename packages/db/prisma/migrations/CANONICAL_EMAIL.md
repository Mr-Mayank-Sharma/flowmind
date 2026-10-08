# Canonical email migration

`20261004030000_canonical_user_email` makes account email case-insensitive by
storing one canonical visible-ASCII representation under the existing unique
index. It trims legacy ASCII edge whitespace and lowercases using the C collation.
It never removes plus tags/dots, merges users, or changes IDs/security fields.

## Deployment and preflight

Back up the target database and test a restored copy first. Stop all application
writers for a maintenance window: the migration locks `users` against writes,
scans it for conflicts, backfills changed addresses and adds a validated CHECK.
The scan/update/constraint can block reads during the final DDL lock upgrade;
measure downtime on the restored copy. Old writers that send noncanonical email
will fail after deployment, so do not roll back just the application version.

Run these read-only diagnostics before `prisma migrate deploy`. Treat the result
as personal data; do not publish it in logs or tickets.

```sql
SELECT id, email
FROM users
WHERE length(btrim(email, E' \t\n\r\f\013')) NOT BETWEEN 1 AND 254
   OR btrim(email, E' \t\n\r\f\013') !~ '^[!-~]+$';

SELECT lower(btrim(email, E' \t\n\r\f\013') COLLATE "C") AS canonical_email,
       array_agg(id ORDER BY id) AS account_ids
FROM users
GROUP BY lower(btrim(email, E' \t\n\r\f\013') COLLATE "C")
HAVING count(*) > 1;
```

Both result sets must be empty. Non-ASCII stored values (including surrounding
Unicode whitespace), empty/oversized values and embedded whitespace stop the
migration. No identity is guessed. A collision requires an explicit operator and
account-owner resolution outside this migration, with ownership and dependent
data reviewed; never delete an account just to make deployment pass.

## Failed preflight

The migration is one PostgreSQL DO statement: a failure rolls back its data and
constraint changes. Prisma can still record a failed migration. Inspect the
target rows, `users_email_canonical_check`, and `_prisma_migrations`; confirm the
failure was this preflight and not a different deployment problem. After an
approved data correction and successful preflight on the restored copy, mark
only this failed migration rolled back and retry deployment:

```sh
pnpm --filter @flowmind/db exec prisma migrate resolve --rolled-back 20261004030000_canonical_user_email
pnpm --filter @flowmind/db exec prisma migrate deploy
```

Use the intended `DATABASE_URL`; these are operator instructions, not authorization
to change an existing installation. Do not reset the database, rewrite applied
SQL, drop the unique index/CHECK, or mark an unapplied migration as applied.

## Verification

```sql
SELECT conname, convalidated, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = 'users'::regclass
  AND conname = 'users_email_canonical_check';
```

The validated CHECK enforces lowercase, visible ASCII and length 1–254. Full
email syntax validation is the shared application's responsibility. Prisma does
not represent CHECK constraints; retain this migration and its direct SQL tests
even when `prisma migrate diff` reports no differences. Six migration regressions
cover valid legacy normalization, collision rollback, unsupported data rollback,
unchanged identity/security fields, and direct-write rejection in owned schemas.
An empty disposable database replays all 16 migrations without schema drift.
