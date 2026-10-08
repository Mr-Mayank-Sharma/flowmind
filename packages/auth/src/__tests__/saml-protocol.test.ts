import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildBoundSamlLoginUrl, parseSamlConfig, samlSpMetadata, verifyBoundSamlResponse } from "../saml-protocol";
import { samlTestBinding, samlTestConfig, samlTestResponse } from "./fixtures/saml";

const config = parseSamlConfig(samlTestConfig);

describe("bound SAML protocol", () => {
  it("generates the exact durable request and existing ACS metadata", async () => {
    const binding = samlTestBinding();
    const relay = "a".repeat(43);
    const url = new URL(await buildBoundSamlLoginUrl(config, binding, relay));
    expect(url.origin + url.pathname).toBe(config.idpSsoUrl);
    expect(url.searchParams.get("RelayState")).toBe(relay);
    const xml = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest")!, "base64")).toString();
    expect(xml).toContain(`ID="${binding.requestId}"`);
    expect(xml).toContain(`AssertionConsumerServiceURL="${binding.acsUrl}"`);
    expect(xml).toContain(`urn:flowmind:${binding.orgId}`);
    const metadata = samlSpMetadata(binding.orgId, binding.acsUrl);
    expect(metadata).toContain(`Location="${binding.acsUrl}"`);
    expect(metadata).toContain('WantAssertionsSigned="true"');
    expect(metadata).not.toContain(config.idpCertificate);
  });

  it("accepts only exact signed subjects and mapped verified assertion attributes", async () => {
    const binding = samlTestBinding();
    const identity = await verifyBoundSamlResponse(config, binding, samlTestResponse({ binding, email: "Saml-Fixture@integration.flowmind.test", subject: "subject-not-an-email" }));
    expect(identity).toEqual({ issuer: config.idpEntityId, nameId: "subject-not-an-email",
      nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent", nameQualifier: config.idpEntityId,
      spNameQualifier: `urn:flowmind:${binding.orgId}`, email: "saml-fixture@integration.flowmind.test", name: "SAML fixture" });
  });

  it.each([
    ["wrong issuer", (xml: string) => xml.replaceAll(config.idpEntityId, "https://other-idp.test")],
    ["wrong audience", (xml: string) => xml.replace(/<saml:Audience>[^<]+/, "<saml:Audience>urn:flowmind:other")],
    ["missing conditions", (xml: string) => xml.replace(/<saml:Conditions.*?<\/saml:Conditions>/, "")],
    ["missing not-before", (xml: string) => xml.replace(/ NotBefore="[^"]+"/, "")],
    ["expired conditions", (xml: string) => xml.replaceAll(/NotOnOrAfter="[^"]+"/g, 'NotOnOrAfter="2020-01-01T00:00:00Z"')],
    ["future conditions", (xml: string) => xml.replace(/NotBefore="[^"]+"/, 'NotBefore="2099-01-01T00:00:00Z"')],
    ["unbounded conditions", (xml: string) => xml.replaceAll(/NotOnOrAfter="[^"]+"/g, 'NotOnOrAfter="2099-01-01T00:00:00Z"')],
    ["wrong recipient", (xml: string) => xml.replace(/Recipient="[^"]+"/, 'Recipient="https://attacker.test/acs"')],
    ["wrong subject correlation", (xml: string) => xml.replace(/InResponseTo="[^"]+"/, 'InResponseTo="_another-request"')],
    ["missing subject confirmation", (xml: string) => xml.replace(/<saml:SubjectConfirmation .*?<\/saml:SubjectConfirmation>/, "")],
    ["non-bearer subject", (xml: string) => xml.replace("urn:oasis:names:tc:SAML:2.0:cm:bearer", "urn:oasis:names:tc:SAML:2.0:cm:holder-of-key")],
    ["transient identity", (xml: string) => xml.replace("nameid-format:persistent", "nameid-format:transient")],
    ["missing stable identity", (xml: string) => xml.replace(/<saml:NameID.*?<\/saml:NameID>/, "")],
    ["missing authentication statement", (xml: string) => xml.replace(/<saml:AuthnStatement.*?<\/saml:AuthnStatement>/, "")],
    ["missing mapped email", (xml: string) => xml.replace(/<saml:Attribute Name="email">.*?<\/saml:Attribute>/, "")],
    ["ambiguous mapped email", (xml: string) => xml.replace("</saml:AttributeStatement>", '<saml:Attribute Name="email"><saml:AttributeValue>other@integration.flowmind.test</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>')],
    ["multiple mapped email values", (xml: string) => xml.replace("</saml:AttributeValue>", '</saml:AttributeValue><saml:AttributeValue>other@integration.flowmind.test</saml:AttributeValue>')],
  ])("rejects signed %s", async (_name, transformAssertion) => {
    const binding = samlTestBinding();
    await expect(verifyBoundSamlResponse(config, binding, samlTestResponse({ binding, transformAssertion }))).rejects.toThrow("Invalid or expired");
  });

  it.each([
    ["wrong destination", (xml: string) => xml.replace(/Destination="[^"]+"/, 'Destination="https://attacker.test/acs"')],
    ["wrong response correlation", (xml: string) => xml.replace(/InResponseTo="[^"]+"/, 'InResponseTo="_another-request"')],
    ["failure status", (xml: string) => xml.replace("status:Success", "status:Responder")],
    ["multiple assertions", (xml: string) => xml.replace("</samlp:Response>", `${xml.match(/<saml:Assertion.*?<\/saml:Assertion>/)![0]}</samlp:Response>`)],
    ["wrapped assertion", (xml: string) => xml.replace(/(<saml:Assertion.*?<\/saml:Assertion>)/, "<wrapper>$1</wrapper>")],
    ["duplicate IDs", (xml: string) => xml.replace(/(<saml:Assertion[^>]* ID=")[^"]+/, `$1${xml.match(/ID="([^"]+)"/)![1]}`)],
    ["DOCTYPE", (xml: string) => `<!DOCTYPE samlp:Response [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${xml}`],
  ])("rejects signed %s", async (_name, transformResponse) => {
    const binding = samlTestBinding();
    await expect(verifyBoundSamlResponse(config, binding, samlTestResponse({ binding, transformResponse }))).rejects.toThrow("Invalid or expired");
  });

  it.each([{ signAssertion: false }, { signResponse: false }, {
    signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1", digestAlgorithm: "http://www.w3.org/2000/09/xmldsig#sha1",
  }])("rejects absent or weak signatures %j", async (options) => {
    const binding = samlTestBinding();
    await expect(verifyBoundSamlResponse(config, binding, samlTestResponse({ binding, ...options }))).rejects.toThrow("Invalid or expired");
  });

  it("rejects modified signed content, bad encoding and oversized XML without exposing library errors", async () => {
    const binding = samlTestBinding();
    const valid = samlTestResponse({ binding });
    const altered = Buffer.from(Buffer.from(valid, "base64").toString().replace("immutable-saml-subject", "attacker-saml-subject")).toString("base64");
    for (const response of [altered, "not-a-base64-assertion", Buffer.alloc(132_000, "a").toString("base64")]) {
      await expect(verifyBoundSamlResponse(config, binding, response)).rejects.toMatchObject({ reason: "IDENTITY", message: "Invalid or expired organization sign-in proof. Restart sign in." });
    }
    await expect(verifyBoundSamlResponse(config, { ...binding, orgId: "other" }, valid)).rejects.toThrow("Invalid or expired");
    await expect(verifyBoundSamlResponse(config, { ...binding, requestId: `_${"z".repeat(43)}` }, valid)).rejects.toThrow("Invalid or expired");
  });

  it.each([{ idpSsoUrl: "http://idp.test/sso" }, { idpSsoUrl: "https://user:password@idp.test/sso" },
    { idpCertificate: "not a certificate" }, { idpEntityId: "" }, { attributeMapping: { email: "email", unknown: true } }])("rejects invalid config %j", (override) => {
    expect(() => parseSamlConfig({ ...samlTestConfig, ...override })).toThrow("configuration is invalid");
  });
});
