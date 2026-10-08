import { createHash } from "node:crypto";
import { prisma, Prisma } from "@flowmind/db";
import { lockOAuthSession, type OAuthSessionBinding } from "./oauth-session";
import { insertAuthSession } from "./session-credentials";
import { parseSamlConfig, samlConfigHash, SamlError, type SamlVerifiedIdentity } from "./saml-protocol";

export interface SamlIdentityProof { orgId: string; configHash: string; identity: SamlVerifiedIdentity }

const identityFields = (identity: Pick<SamlVerifiedIdentity, "issuer" | "nameId" | "nameIdFormat" | "nameQualifier" | "spNameQualifier">) => ({ issuer: identity.issuer, nameId: identity.nameId,
  nameIdFormat: identity.nameIdFormat, nameQualifier: identity.nameQualifier, spNameQualifier: identity.spNameQualifier });
const identityHash = (identity: SamlVerifiedIdentity) => createHash("sha256").update(JSON.stringify(identityFields(identity))).digest("hex");
const conflict = () => new SamlError("LINK_REQUIRED", "This organization identity requires independent account linking. No accounts were merged.");

async function lockConfiguredOrg(db: Prisma.TransactionClient, proof: SamlIdentityProof) {
  await db.$queryRaw`SELECT "id" FROM "orgs" WHERE "id" = ${proof.orgId} FOR UPDATE`;
  const org = await db.org.findUnique({ where: { id: proof.orgId } });
  if (!org || samlConfigHash(parseSamlConfig(org.samlConfig)) !== proof.configHash) throw new SamlError("IDENTITY", "Organization sign-in configuration changed. Restart sign in.");
}

export async function userFromSamlProof(proof: SamlIdentityProof) {
  return prisma.$transaction(async (db) => {
    await lockConfiguredOrg(db, proof);
    const mapped = await db.samlIdentity.findUnique({ where: { orgId_identityHash: { orgId: proof.orgId, identityHash: identityHash(proof.identity) } } });
    if (mapped) {
      if (JSON.stringify(identityFields(mapped)) !== JSON.stringify(identityFields(proof.identity))) throw conflict();
      const membership = await db.orgMember.findUnique({ where: { orgId_userId: { orgId: proof.orgId, userId: mapped.userId } }, include: { user: true } });
      if (!membership) throw new SamlError("IDENTITY", "Organization membership is required to sign in");
      return membership.user;
    }
    if (await db.user.findUnique({ where: { email: proof.identity.email }, select: { id: true } })) throw conflict();
    try {
      const user = await db.user.create({ data: { email: proof.identity.email, name: proof.identity.name, orgId: proof.orgId } });
      await db.orgMember.create({ data: { orgId: proof.orgId, userId: user.id, role: "MEMBER" } });
      await db.samlIdentity.create({ data: { orgId: proof.orgId, userId: user.id, identityHash: identityHash(proof.identity), ...identityFields(proof.identity) } });
      return user;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw conflict();
      throw error;
    }
  });
}

export async function linkSamlProof(proof: SamlIdentityProof, binding: OAuthSessionBinding) {
  return prisma.$transaction(async (db) => {
    await lockConfiguredOrg(db, proof);
    await lockOAuthSession(db, binding);
    const member = await db.orgMember.findUnique({ where: { orgId_userId: { orgId: proof.orgId, userId: binding.userId } } });
    if (!member) throw new SamlError("IDENTITY", "Organization membership is required to link an identity");
    const hash = identityHash(proof.identity);
    if (await db.samlIdentity.findUnique({ where: { orgId_identityHash: { orgId: proof.orgId, identityHash: hash } } })) throw conflict();
    await db.samlIdentity.create({ data: { orgId: proof.orgId, userId: binding.userId, identityHash: hash, ...identityFields(proof.identity) } });
    const user = await db.user.update({ where: { id: binding.userId }, data: { authVersion: { increment: 1 } } });
    await db.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    return { user, tokens: await insertAuthSession(db, user.id, user.authVersion) };
  });
}
