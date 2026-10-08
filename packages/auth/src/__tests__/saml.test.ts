import { X509Certificate } from "node:crypto";
import { describe, it, expect } from "vitest";
import { parseIdpMetadata } from "../strategies/saml";
import { samlTestCertificate } from "./fixtures/saml";

const certificate = samlTestCertificate.replace(/-----[^-]+-----|\s/g, "");
const metadata = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.example.com/entity">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso"/>
    <md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

describe("SAML identity provider metadata", () => {
  it("parses one namespaced redirect endpoint and valid signing certificate", () => {
    expect(parseIdpMetadata(metadata)).toEqual({ entryPoint: "https://idp.example.com/sso", issuer: "https://idp.example.com/entity", cert: new X509Certificate(samlTestCertificate).toString() });
  });

  it.each([
    ["non-XML", "not xml"],
    ["DOCTYPE", `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${metadata}`],
    ["missing issuer", metadata.replace('entityID="https://idp.example.com/entity"', "")],
    ["missing certificate", metadata.replace(certificate, "")],
    ["HTTP endpoint", metadata.replace("https://idp.example.com/sso", "http://idp.example.com/sso")],
    ["wrong namespace", metadata.replace("urn:oasis:names:tc:SAML:2.0:metadata", "urn:attacker")],
    ["wrong binding", metadata.replace("bindings:HTTP-Redirect", "bindings:HTTP-POST")],
    ["duplicate endpoints", metadata.replace("</md:IDPSSODescriptor>", '<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://other.example.com/sso"/></md:IDPSSODescriptor>')],
    ["multiple entities", `<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata">${metadata}</md:EntitiesDescriptor>`],
    ["oversized metadata", metadata + " ".repeat(131_073)],
  ])("rejects %s without defaults or entity expansion", (_name, xml) => {
    expect(() => parseIdpMetadata(xml)).toThrow("Invalid or ambiguous SAML identity provider metadata");
  });
});
