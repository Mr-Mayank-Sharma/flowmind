import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import type { WebAuthnAuthenticationResponse, WebAuthnRegistrationResponse } from "@flowmind/auth"

function cborHeader(major: number, size: number): Buffer {
  if (size < 24) return Buffer.from([(major << 5) | size])
  if (size < 256) return Buffer.from([(major << 5) | 24, size])
  if (size > 65535) throw new Error("Fixture CBOR value is too large")
  const result = Buffer.alloc(3)
  result[0] = (major << 5) | 25
  result.writeUInt16BE(size, 1)
  return result
}

function cborInteger(value: number) {
  return value >= 0 ? cborHeader(0, value) : cborHeader(1, -1 - value)
}

function cborBytes(value: Buffer) {
  return Buffer.concat([cborHeader(2, value.length), value])
}

function cborText(value: string) {
  const bytes = Buffer.from(value)
  return Buffer.concat([cborHeader(3, bytes.length), bytes])
}

function cborMap(entries: [Buffer, Buffer][]) {
  return Buffer.concat([cborHeader(5, entries.length), ...entries.flat()])
}

interface Ceremony {
  origin?: string
  rpId?: string
  flags?: number
  counter?: number
  type?: string
  crossOrigin?: boolean
  topOrigin?: string
  invalidSignature?: boolean
}

function clientData(challenge: string, type: string, values: Ceremony) {
  return Buffer.from(JSON.stringify({ type: values.type ?? type, challenge, origin: values.origin ?? process.env.APP_URL!,
    crossOrigin: values.crossOrigin ?? false, ...(values.topOrigin ? { topOrigin: values.topOrigin } : {}) }))
}

function authenticatorData(values: Ceremony, flags: number) {
  const count = Buffer.alloc(4)
  count.writeUInt32BE(values.counter ?? 0)
  return Buffer.concat([createHash("sha256").update(values.rpId ?? "localhost").digest(), Buffer.from([values.flags ?? flags]), count])
}

export function createPasskeyAuthenticator() {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const publicJwk = keys.publicKey.export({ format: "jwk" })
  if (!publicJwk.x || !publicJwk.y) throw new Error("Fixture EC public key is missing coordinates")
  const id = randomBytes(32)
  const publicKey = cborMap([
    [cborInteger(1), cborInteger(2)], [cborInteger(3), cborInteger(-7)],
    [cborInteger(-1), cborInteger(1)], [cborInteger(-2), cborBytes(Buffer.from(publicJwk.x, "base64url"))],
    [cborInteger(-3), cborBytes(Buffer.from(publicJwk.y, "base64url"))],
  ])
  const signature = (data: Buffer, invalid: boolean | undefined) => sign("sha256", data,
    invalid ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey : keys.privateKey)
  return {
    id: id.toString("base64url"), publicKey,
    registration(challenge: string, values: Ceremony = {}): WebAuthnRegistrationResponse {
      const client = clientData(challenge, "webauthn.create", values)
      const length = Buffer.alloc(2)
      length.writeUInt16BE(id.length)
      const authData = Buffer.concat([authenticatorData(values, 0x45), Buffer.alloc(16), length, id, publicKey])
      const attestation = cborMap([
        [cborText("fmt"), cborText("packed")], [cborText("authData"), cborBytes(authData)],
        [cborText("attStmt"), cborMap([
          [cborText("alg"), cborInteger(-7)],
          [cborText("sig"), cborBytes(signature(Buffer.concat([authData, createHash("sha256").update(client).digest()]), values.invalidSignature))],
        ])],
      ])
      return { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key",
        clientExtensionResults: { credProps: { rk: true } }, authenticatorAttachment: "platform",
        response: { clientDataJSON: client.toString("base64url"), attestationObject: attestation.toString("base64url"), transports: ["internal"] } }
    },
    authentication(challenge: string, userId: string, values: Ceremony = {}): WebAuthnAuthenticationResponse {
      const client = clientData(challenge, "webauthn.get", values)
      const authData = authenticatorData(values, 0x05)
      return { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: client.toString("base64url"), authenticatorData: authData.toString("base64url"),
          userHandle: Buffer.from(userId).toString("base64url"),
          signature: signature(Buffer.concat([authData, createHash("sha256").update(client).digest()]), values.invalidSignature).toString("base64url") } }
    },
  }
}
