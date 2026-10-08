DO $migration$
BEGIN
  LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE;

  IF EXISTS (
    SELECT 1 FROM "users"
    WHERE length(btrim("email", E' \t\n\r\f\013')) NOT BETWEEN 1 AND 254
       OR btrim("email", E' \t\n\r\f\013') !~ '^[!-~]+$'
  ) THEN
    RAISE EXCEPTION 'Email normalization blocked: unsupported stored address. Review users before retrying.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "users"
    GROUP BY lower(btrim("email", E' \t\n\r\f\013') COLLATE "C")
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Email normalization blocked: colliding accounts require explicit owner resolution. No accounts were changed.';
  END IF;

  UPDATE "users"
  SET "email" = lower(btrim("email", E' \t\n\r\f\013') COLLATE "C")
  WHERE "email" <> lower(btrim("email", E' \t\n\r\f\013') COLLATE "C");

  ALTER TABLE "users" ADD CONSTRAINT "users_email_canonical_check" CHECK (
    "email" = lower("email" COLLATE "C")
    AND "email" ~ '^[!-~]+$'
    AND length("email") BETWEEN 1 AND 254
  );
END
$migration$;
