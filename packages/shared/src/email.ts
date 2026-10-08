import { z } from "zod";

export const emailSchema = z.string()
  .trim()
  .max(254)
  .regex(/^[!-~]+$/, "Use an ASCII email address")
  .email()
  .transform((email) => email.toLowerCase());
