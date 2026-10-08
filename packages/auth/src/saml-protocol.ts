import { createHash, X509Certificate } from "node:crypto";
import { DOMParser, type Element as XmlElement } from "@xmldom/xmldom";
import { SAML, ValidateInResponseTo, generateServiceProviderMetadata, type CacheProvider } from "@node-saml/node-saml";
import { SignedXml } from "xml-crypto";
import { z } from "zod";
import { emailSchema } from "@flowmind/shared";

const ASSERTION_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
const PROTOCOL_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
const SIGNATURE_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXCLUSIVE = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const REQUEST_PATTERN = /^_[A-Za-z0-9_-]{43}$/;
const TEXT_PATTERN = /^[^\x00-\x1f\x7f]+$/;
const MAX_XML_BYTES = 131_072;
const MAX_AGE = 300_000;
const CLOCK_SKEW = 30_000;

export class SamlError extends Error {
  constructor(public readonly reason: "CONFIGURATION" | "IDENTITY" | "LINK_REQUIRED", message: string) {
    super(message); this.name = "SamlError";
  }
}

const invalid = () => new SamlError("IDENTITY", "Invalid or expired organization sign-in proof. Restart sign in.");
const boundedText = (max: number) => z.string().min(1).max(max).regex(TEXT_PATTERN);
const configSchema = z.object({
  idpEntityId: boundedText(1024),
  idpSsoUrl: z.string().max(2048).url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  }),
  idpCertificate: z.string().min(1).max(16_384),
  attributeMapping: z.object({ email: boundedText(200).default("email"), name: boundedText(200).default("name") }).strict().default({ email: "email", name: "name" }),
}).strict();

export type OrgSamlConfig = z.infer<typeof configSchema>;
export const samlConfigHash = (config: OrgSamlConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

export function parseIdpMetadata(xml: string): { entryPoint: string; cert: string; issuer: string } {
  try {
    const metadataNamespace = "urn:oasis:names:tc:SAML:2.0:metadata";
    const root = parseXml(xml).documentElement;
    if (!root || root.namespaceURI !== metadataNamespace || root.localName !== "EntityDescriptor") throw invalid();
    const descriptor = one(root, metadataNamespace, "IDPSSODescriptor");
    if (!descriptor.getAttribute("protocolSupportEnumeration")?.split(/\s+/).includes("urn:oasis:names:tc:SAML:2.0:protocol")) throw invalid();
    const redirects = children(descriptor, metadataNamespace, "SingleSignOnService").filter((node) => node.getAttribute("Binding") === "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect");
    const keys = children(descriptor, metadataNamespace, "KeyDescriptor").filter((node) => !node.getAttribute("use") || node.getAttribute("use") === "signing");
    if (redirects.length !== 1 || keys.length !== 1) throw invalid();
    const certificate = one(one(one(keys[0]!, SIGNATURE_NS, "KeyInfo"), SIGNATURE_NS, "X509Data"), SIGNATURE_NS, "X509Certificate");
    if (Array.from(certificate.childNodes).some((child) => child.nodeType === 1)) throw invalid();
    const config = parseSamlConfig({ idpEntityId: root.getAttribute("entityID"), idpSsoUrl: redirects[0]!.getAttribute("Location"), idpCertificate: certificate.textContent });
    return { entryPoint: config.idpSsoUrl, cert: config.idpCertificate, issuer: config.idpEntityId };
  } catch { throw new SamlError("CONFIGURATION", "Invalid or ambiguous SAML identity provider metadata"); }
}
export interface SamlRequestBinding { orgId: string; requestId: string; createdAt: Date; acsUrl: string }
export interface SamlVerifiedIdentity {
  issuer: string; nameId: string; nameIdFormat: string; nameQualifier: string;
  spNameQualifier: string; email: string; name: string;
}

export function parseSamlConfig(value: unknown): OrgSamlConfig {
  try {
    const config = configSchema.parse(value);
    const body = config.idpCertificate.trim();
    const pem = body.startsWith("-----BEGIN CERTIFICATE-----") ? body : `-----BEGIN CERTIFICATE-----\n${body.replace(/\s/g, "")}\n-----END CERTIFICATE-----`;
    if ((pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1 || !pem.endsWith("-----END CERTIFICATE-----")) throw new Error();
    const cert = new X509Certificate(pem);
    if (cert.publicKey.asymmetricKeyType !== "rsa" || (cert.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
      || Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) <= Date.now()) throw new Error();
    return { ...config, idpCertificate: cert.toString() };
  } catch { throw new SamlError("CONFIGURATION", "Organization sign-in configuration is invalid or unavailable"); }
}

function parseXml(xml: string) {
  if (Buffer.byteLength(xml, "utf8") > MAX_XML_BYTES || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw invalid();
  const doc = new DOMParser({ onError: () => { throw invalid(); } }).parseFromString(xml, "text/xml");
  if (!doc.documentElement || doc.doctype) throw invalid();
  const ids = new Set<string>();
  const stack = [{ node: doc.documentElement, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (++count > 2048 || depth > 24) throw invalid();
    for (const attribute of ["ID", "Id", "id"]) {
      if (!node.hasAttribute(attribute)) continue;
      const id = node.getAttribute(attribute)!;
      if (!id || ids.has(id)) throw invalid();
      ids.add(id);
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) stack.push({ node: child as XmlElement, depth: depth + 1 });
    }
  }
  return doc;
}

function children(node: XmlElement, namespace: string, name: string): XmlElement[] {
  const result: XmlElement[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (child as XmlElement).namespaceURI === namespace && child.localName === name) result.push(child as XmlElement);
  }
  return result;
}

function one(node: XmlElement, namespace: string, name: string): XmlElement {
  const values = children(node, namespace, name);
  if (values.length !== 1) throw invalid();
  return values[0]!;
}

function text(node: XmlElement, max = 1024): string {
  if (Array.from(node.childNodes).some((child) => child.nodeType === 1)) throw invalid();
  const value = node.textContent ?? "";
  if (!value || value.length > max || !TEXT_PATTERN.test(value)) throw invalid();
  return value;
}

function timestamp(value: string | null): number {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) throw invalid();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw invalid();
  return parsed;
}

function validity(node: XmlElement, issueInstant: number, requireNotBefore: boolean): void {
  const end = timestamp(node.getAttribute("NotOnOrAfter"));
  const start = node.hasAttribute("NotBefore") ? timestamp(node.getAttribute("NotBefore")) : null;
  const now = Date.now();
  if ((requireNotBefore && start === null) || (start !== null && (start > now + CLOCK_SKEW || start >= end))
    || end <= now - CLOCK_SKEW || end > issueInstant + MAX_AGE + CLOCK_SKEW) throw invalid();
}

function signaturePolicy(node: XmlElement): XmlElement {
  const signature = one(node, SIGNATURE_NS, "Signature");
  const info = one(signature, SIGNATURE_NS, "SignedInfo");
  const algorithms = new Set(["http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512"]);
  if (!algorithms.has(one(info, SIGNATURE_NS, "SignatureMethod").getAttribute("Algorithm") ?? "")
    || one(info, SIGNATURE_NS, "CanonicalizationMethod").getAttribute("Algorithm") !== EXCLUSIVE) throw invalid();
  const reference = one(info, SIGNATURE_NS, "Reference");
  const id = node.getAttribute("ID");
  if (!id || !/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(id) || reference.getAttribute("URI") !== `#${id}`) throw invalid();
  const digest = one(reference, SIGNATURE_NS, "DigestMethod").getAttribute("Algorithm");
  if (digest !== "http://www.w3.org/2001/04/xmlenc#sha256" && digest !== "http://www.w3.org/2001/04/xmlenc#sha512") throw invalid();
  const transforms = children(one(reference, SIGNATURE_NS, "Transforms"), SIGNATURE_NS, "Transform");
  if (transforms.length !== 2 || transforms[0]!.getAttribute("Algorithm") !== ENVELOPED || transforms[1]!.getAttribute("Algorithm") !== EXCLUSIVE) throw invalid();
  return signature;
}

function boundSaml(config: OrgSamlConfig, binding: SamlRequestBinding): SAML {
  if (!REQUEST_PATTERN.test(binding.requestId) || !binding.orgId || !Number.isFinite(binding.createdAt.getTime())
    || binding.createdAt.getTime() > Date.now() + CLOCK_SKEW || binding.createdAt.getTime() <= Date.now() - 600_000) throw invalid();
  const cache: CacheProvider = {
    saveAsync: async (key, value) => {
      if (key !== binding.requestId) throw invalid();
      return { value, createdAt: binding.createdAt.getTime() };
    },
    getAsync: async (key) => key === binding.requestId ? binding.createdAt.toISOString() : null,
    removeAsync: async (key) => key === binding.requestId ? binding.createdAt.toISOString() : null,
  };
  return new SAML({
    issuer: `urn:flowmind:${binding.orgId}`, audience: `urn:flowmind:${binding.orgId}`,
    callbackUrl: binding.acsUrl, entryPoint: config.idpSsoUrl, idpIssuer: config.idpEntityId,
    idpCert: config.idpCertificate, wantAssertionsSigned: true, wantAuthnResponseSigned: true,
    validateInResponseTo: ValidateInResponseTo.always, cacheProvider: cache,
    generateUniqueId: () => binding.requestId, requestIdExpirationPeriodMs: 600_000,
    maxAssertionAgeMs: MAX_AGE, acceptedClockSkewMs: CLOCK_SKEW,
    identifierFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
    disableRequestedAuthnContext: true, signatureAlgorithm: "sha256", digestAlgorithm: "sha256",
  });
}

export async function buildBoundSamlLoginUrl(config: OrgSamlConfig, binding: SamlRequestBinding, relayState: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(relayState)) throw invalid();
  return boundSaml(config, binding).getAuthorizeUrlAsync(relayState, undefined, {});
}

export function samlSpMetadata(orgId: string, acsUrl: string): string {
  return generateServiceProviderMetadata({ issuer: `urn:flowmind:${orgId}`, callbackUrl: acsUrl,
    identifierFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent", wantAssertionsSigned: true });
}

export async function verifyBoundSamlResponse(config: OrgSamlConfig, binding: SamlRequestBinding, response: string): Promise<SamlVerifiedIdentity> {
  try {
    if (response.length > 174_764 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(response)) throw invalid();
    const bytes = Buffer.from(response, "base64");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const doc = parseXml(xml);
    const root = doc.documentElement!;
    if (root.localName !== "Response" || root.namespaceURI !== PROTOCOL_NS || root.getAttribute("Version") !== "2.0"
      || root.getAttribute("InResponseTo") !== binding.requestId) throw invalid();
    const originalAssertions = children(root, ASSERTION_NS, "Assertion");
    if (originalAssertions.length !== 1 || doc.getElementsByTagNameNS(ASSERTION_NS, "Assertion").length !== 1
      || doc.getElementsByTagNameNS(ASSERTION_NS, "EncryptedAssertion").length !== 0) throw invalid();
    signaturePolicy(originalAssertions[0]!);
    const signature = signaturePolicy(root);
    const verifier = new SignedXml({ publicCert: config.idpCertificate, getCertFromKeyInfo: () => null });
    verifier.loadSignature(signature.toString());
    if (!verifier.checkSignature(xml) || verifier.getSignedReferences().length !== 1) throw invalid();
    const envelope = parseXml(verifier.getSignedReferences()[0]!).documentElement!;
    if (envelope.localName !== "Response" || envelope.namespaceURI !== PROTOCOL_NS
      || envelope.getAttribute("Destination") !== binding.acsUrl || envelope.getAttribute("InResponseTo") !== binding.requestId
      || text(one(envelope, ASSERTION_NS, "Issuer")) !== config.idpEntityId) throw invalid();
    const responseInstant = timestamp(envelope.getAttribute("IssueInstant"));
    if (responseInstant > Date.now() + CLOCK_SKEW || responseInstant < Date.now() - MAX_AGE - CLOCK_SKEW) throw invalid();
    const status = one(envelope, PROTOCOL_NS, "Status");
    if (one(status, PROTOCOL_NS, "StatusCode").getAttribute("Value") !== "urn:oasis:names:tc:SAML:2.0:status:Success") throw invalid();
    const { profile, loggedOut } = await boundSaml(config, binding).validatePostResponseAsync({ SAMLResponse: response });
    if (!profile || loggedOut || !profile.getAssertionXml) throw invalid();
    const assertion = parseXml(profile.getAssertionXml()).documentElement!;
    if (assertion.localName !== "Assertion" || assertion.namespaceURI !== ASSERTION_NS || assertion.getAttribute("Version") !== "2.0"
      || text(one(assertion, ASSERTION_NS, "Issuer")) !== config.idpEntityId) throw invalid();
    const instant = timestamp(assertion.getAttribute("IssueInstant"));
    if (instant > Date.now() + CLOCK_SKEW || instant < Date.now() - MAX_AGE - CLOCK_SKEW) throw invalid();
    const conditions = one(assertion, ASSERTION_NS, "Conditions");
    validity(conditions, instant, true);
    const audiences = children(conditions, ASSERTION_NS, "AudienceRestriction");
    if (!audiences.length || audiences.some((value) => text(one(value, ASSERTION_NS, "Audience")) !== `urn:flowmind:${binding.orgId}`)) throw invalid();
    const subject = one(assertion, ASSERTION_NS, "Subject");
    const name = one(subject, ASSERTION_NS, "NameID");
    const confirmation = one(subject, ASSERTION_NS, "SubjectConfirmation");
    if (confirmation.getAttribute("Method") !== "urn:oasis:names:tc:SAML:2.0:cm:bearer") throw invalid();
    const data = one(confirmation, ASSERTION_NS, "SubjectConfirmationData");
    if (data.getAttribute("Recipient") !== binding.acsUrl || data.getAttribute("InResponseTo") !== binding.requestId) throw invalid();
    validity(data, instant, false);
    const authn = one(assertion, ASSERTION_NS, "AuthnStatement");
    if (timestamp(authn.getAttribute("AuthnInstant")) > Date.now() + CLOCK_SKEW) throw invalid();
    const attributes = new Map<string, string>();
    for (const statement of children(assertion, ASSERTION_NS, "AttributeStatement")) {
      for (const attribute of children(statement, ASSERTION_NS, "Attribute")) {
        const key = attribute.getAttribute("Name");
        if (!key || key.length > 200 || attributes.has(key)) throw invalid();
        attributes.set(key, text(one(attribute, ASSERTION_NS, "AttributeValue")));
      }
    }
    const email = emailSchema.parse(attributes.get(config.attributeMapping.email));
    const optional = (attribute: string) => {
      const value = name.getAttribute(attribute) ?? "";
      if (value.length > 1024 || (value && !TEXT_PATTERN.test(value))) throw invalid();
      return value;
    };
    const format = optional("Format");
    if (!format || format === "urn:oasis:names:tc:SAML:2.0:nameid-format:transient") throw invalid();
    return { issuer: config.idpEntityId, nameId: text(name), nameIdFormat: format,
      nameQualifier: optional("NameQualifier"), spNameQualifier: optional("SPNameQualifier"), email,
      name: (attributes.get(config.attributeMapping.name) ?? email.split("@")[0]!).slice(0, 100) };
  } catch { throw invalid(); }
}
