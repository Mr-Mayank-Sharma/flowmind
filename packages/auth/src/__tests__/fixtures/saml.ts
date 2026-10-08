import { randomBytes, randomUUID } from "node:crypto";
import { SignedXml } from "xml-crypto";
import type { SamlRequestBinding } from "../../saml-protocol";

// Public test-only signing material; never imported by application entrypoints.
export const samlTestKey = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7Faaq558fSvSY
s3VXCE2hzdxeepONZM/4NRa8tbeggQ+p/xCMqpWitgLgqvuMRhcLebZeMWs2INCG
fOqkizC71x5JToijB0wjEKdU//DO/nlTme2yk/rBmNkgqUrVQ9VbvibnEYbr9JjX
uf73MQESGkPbqXks07+68xaJ1hIu6ueb5KlqbC1fsmfGG9EHcy5lZYrPOf62NOXZ
izs+L5kd20WCf++K0Ze0qPz0cAxKquTAfNWxgrJQkuOjEQg2Kta9OZPUtZwKasPf
+QK+8UqimJ7YCE4GWSkADY435oVWQ3mHSGGRhe2U6yjEwwURbnqT6MLm4O89qTTY
uuK4TVx/AgMBAAECggEAV58r2NazrZ3XEl/WwMT4SySWJj/ltK73QqpmtEqtrsRT
uExojWFlxPfXQC+Esi2vpGXEdrhRnN/gmmSOJzOzxv5ZRn88OpLz42Zs4MAgomoI
HBI3hFCPfLXgV85CaMElABt+r/GDDicYoM0Rr+epNzfK+WoWAVtJbL9mmncDPCpk
9fHOBu9K/hkqVjyX8F3jCGz8W/tUVNyTIWCILeSox1XRauC3GuXgqR6BPXzx+b3f
78mtA2ZcGtIsvIN8Y2FT8nbf9nQ/bsLxgSy7dVsfSwzx77RYqUv/wi4VZzXTy2QP
rGtoaBBnUmRTqeLz9o7wC03liISLSAH+oHaSQ0EkIQKBgQD8AbfbKjNOr+lyi49W
RLyC6JIgFiROrOO4d4IHjDAWDKuJRdfQBLSkSB+1X2upvpFMLNmdx7OYx8RMtU1Q
mactZq2oxyFJkgtg1F3Fb8ZJdlfJd7yFdWk6dmmoeKpUpAFhV7FmVqJEJipJ+yGo
7yMGcLxXP/Q+3jt+ODF+ot31YQKBgQC+DJJqTawcqfy45nig1Y4+2EW+JHsKPSTs
h46yE2nj+P2WX+0zkqpSaDGalZqDmA6W7IojAgFP7ZR5Y+K+afqYUCwCj71mG3WB
2Eyhp4DNwPVCJPT4icJUurUPnefQ49V4br/2cWYM2aYzqzZhdHfLNSjm+/tmD4bP
8KwhYky93wKBgHvIYEXP2bnZ4GI6OOLYCnyGvlfyaE0Y0RYn5X/NlUUPXiakXtg3
p39WSfTt9NVA3N+82/uLPyVZYouHNn3Tq3E6kSxo+2nGyb37MkArogstjPtRzBEF
1fU4erec5ZWDpYXp7CJnhXbSBE2ohCUVqW+danW03UUQJcre0TjxyPKhAoGAfoZC
J9GEJyUoYjTV1EW4yLAVZmxFGeDxJyNsZbO1CJgow6cjdPVMvUYu1/qHftqJxALA
SGQ6WWsTMOnF9/z4X9ToJ+BoOIVJauOEyQ6KGvE+lwWhraGRJfWTO01mGtTDtsUM
udZvGVkBZF60+paedkPy8iyKBz2JBAD3p9YYv0MCgYEA18YMBYyXgtCe8UTIXvhE
N/xpr+9hfVpwT/e+abL06EA97oWRjjrOHYAp3zkEajoY3fninRaKsaoesQ1q6m0d
tNx7kG+Zd+F1Eb2A8PNopwsVxvI69rjyeyuowllqhcqqhwsRiO6O0Sr5n255RqUc
m2LGrWN7n0xylrBvchjCP7M=
-----END PRIVATE KEY-----`;

export const samlTestCertificate = `-----BEGIN CERTIFICATE-----
MIIDPTCCAiWgAwIBAgIUSzmAFsyPhO/2bBHru0HtCe26OQMwDQYJKoZIhvcNAQEL
BQAwLjEsMCoGA1UEAwwjRmxvd01pbmQgaXNvbGF0ZWQgU0FNTCB0ZXN0IGZpeHR1
cmUwHhcNMjYxMDA1MDMyMTE5WhcNMzYxMDAyMDMyMTE5WjAuMSwwKgYDVQQDDCNG
bG93TWluZCBpc29sYXRlZCBTQU1MIHRlc3QgZml4dHVyZTCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBALsVpqrnnx9K9JizdVcITaHN3F56k41kz/g1Fry1
t6CBD6n/EIyqlaK2AuCq+4xGFwt5tl4xazYg0IZ86qSLMLvXHklOiKMHTCMQp1T/
8M7+eVOZ7bKT+sGY2SCpStVD1Vu+JucRhuv0mNe5/vcxARIaQ9upeSzTv7rzFonW
Ei7q55vkqWpsLV+yZ8Yb0QdzLmVlis85/rY05dmLOz4vmR3bRYJ/74rRl7So/PRw
DEqq5MB81bGCslCS46MRCDYq1r05k9S1nApqw9/5Ar7xSqKYntgITgZZKQANjjfm
hVZDeYdIYZGF7ZTrKMTDBRFuepPowubg7z2pNNi64rhNXH8CAwEAAaNTMFEwHQYD
VR0OBBYEFNO84HPmEt8AL9h3yI3XXuTj9aUqMB8GA1UdIwQYMBaAFNO84HPmEt8A
L9h3yI3XXuTj9aUqMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEB
AE1Yczz/RodTJ0Rq2Crk9drojTpxZzR6Pj+PQzAHkWYE1FXLAms8AH9YI85kkS0l
EOYUHxjEQm2IHcH2SVvsEP2Sp7H8QzkD2zlhfK8m0HpOAqq2fx2yO6gvVlOJr2sp
+iQIy7n1TIwrpMqoUsXMZZkMfNumTb+Qps1atT213tJlJxJD5vCCSCTUBKiH8X5Y
BZVdkTgh+CIEkwB+JXa0CUvHNvJDF0WHoe2HG3UoWlhbe3pR/b5oBPQsIX0gsVD2
RoIETAM5LWA7x+XfbIZS2yk024tfoWuQlyjm8OlciB9ihFy0XLfv+LAoyuKZ0HCB
9Dn5KYj/HO6kQIedWg3o0fA=
-----END CERTIFICATE-----`;

export const samlTestConfig = { idpEntityId: "https://idp.integration.flowmind.test/entity", idpSsoUrl: "https://idp.integration.flowmind.test/sso", idpCertificate: samlTestCertificate };

export function samlTestBinding(orgId = "saml-test-org"): SamlRequestBinding {
  return { orgId, requestId: `_${randomBytes(32).toString("base64url")}`, createdAt: new Date(), acsUrl: "http://localhost:3001/auth/saml/acs" };
}

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

interface SamlFixtureOptions {
  binding: SamlRequestBinding;
  email?: string;
  subject?: string;
  issuer?: string;
  transformAssertion?: (xml: string) => string;
  transformResponse?: (xml: string) => string;
  signAssertion?: boolean;
  signResponse?: boolean;
  signatureAlgorithm?: string;
  digestAlgorithm?: string;
}

function sign(xml: string, kind: "Assertion" | "Response", options: SamlFixtureOptions): string {
  const signature = new SignedXml({ privateKey: samlTestKey, publicCert: samlTestCertificate,
    signatureAlgorithm: options.signatureAlgorithm ?? "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#" });
  signature.addReference({ xpath: `/*[local-name()='${kind}']`,
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
    digestAlgorithm: options.digestAlgorithm ?? "http://www.w3.org/2001/04/xmlenc#sha256" });
  signature.computeSignature(xml, { prefix: "ds", location: { reference: `/*[local-name()='${kind}']/*[local-name()='Issuer']`, action: "after" } });
  return signature.getSignedXml();
}

export function samlTestResponse(options: SamlFixtureOptions): string {
  const { binding } = options;
  const now = Date.now();
  const instant = new Date(now).toISOString();
  const notBefore = new Date(now - 10_000).toISOString();
  const expiry = new Date(now + 120_000).toISOString();
  const issuer = escape(options.issuer ?? samlTestConfig.idpEntityId);
  const email = escape(options.email ?? "saml-fixture@integration.flowmind.test");
  let assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${instant}"><saml:Issuer>${issuer}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent" NameQualifier="${issuer}" SPNameQualifier="urn:flowmind:${escape(binding.orgId)}">${escape(options.subject ?? "immutable-saml-subject")}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData Recipient="${escape(binding.acsUrl)}" InResponseTo="${escape(binding.requestId)}" NotOnOrAfter="${expiry}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${expiry}"><saml:AudienceRestriction><saml:Audience>urn:flowmind:${escape(binding.orgId)}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${instant}" SessionIndex="fixture"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${email}</saml:AttributeValue></saml:Attribute><saml:Attribute Name="name"><saml:AttributeValue>SAML fixture</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion>`;
  assertion = options.transformAssertion?.(assertion) ?? assertion;
  if (options.signAssertion !== false) assertion = sign(assertion, "Assertion", options);
  let response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${instant}" Destination="${escape(binding.acsUrl)}" InResponseTo="${escape(binding.requestId)}"><saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`;
  response = options.transformResponse?.(response) ?? response;
  if (options.signResponse !== false) response = sign(response, "Response", options);
  return Buffer.from(response).toString("base64");
}
