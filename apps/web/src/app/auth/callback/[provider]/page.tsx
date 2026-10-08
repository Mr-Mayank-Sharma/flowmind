"use client"

import { useEffect, useRef, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import Link from "next/link"
import { Loader2, Lock } from "lucide-react"
import { startRegistration } from "@simplewebauthn/browser"
import { useAuth } from "@/hooks/use-auth"
import { api, type MfaChallenge, type ProviderConfirmation, type ProviderMfaEnrollment, type ProviderPasskeyEnrollment } from "@/lib/api"
import { internalAuthRedirect } from "@/lib/auth-redirect"
import { continueProviderRequest } from "@/lib/provider-navigation"
import { ProviderMfaSetup } from "@/components/settings/provider-mfa-setup"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent } from "@/components/ui/card"

export default function OAuthCallbackPage() {
  const { provider } = useParams<{ provider: string }>()
  const router = useRouter()
  const { completeSso, completeMfa } = useAuth()
  const operation = useRef<Promise<MfaChallenge | ProviderConfirmation | undefined> | null>(null)
  const destination = useRef("/home")
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null)
  const [enrollment, setEnrollment] = useState<ProviderMfaEnrollment | null>(null)
  const [passkey, setPasskey] = useState<ProviderPasskeyEnrollment | null>(null)
  const [security, setSecurity] = useState(false)
  const [code, setCode] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    let active = true
    if (!operation.current) {
      const params = new URLSearchParams(window.location.search)
      window.history.replaceState(window.history.state, "", window.location.pathname)
      operation.current = (async () => {
        if (!["google", "github"].includes(provider) || params.getAll("state").length !== 1
          || params.getAll("code").length > 1 || params.getAll("error").length > 1) throw new Error("Invalid sign-in callback. Return to sign in and start again.")
        const state = params.get("state") ?? ""
        if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("Missing sign-in request. Return to sign in and start again.")
        destination.current = internalAuthRedirect(sessionStorage.getItem(`flowmind-oauth-return:${state}`))
        sessionStorage.removeItem(`flowmind-oauth-return:${state}`)
        const hint = sessionStorage.getItem(`flowmind-oauth-purpose:${state}`)
        const purpose = hint === "link" || hint === "security" ? hint : "login"
        sessionStorage.removeItem(`flowmind-oauth-purpose:${state}`)
        setSecurity(purpose !== "login")
        const input = { provider, state, code: params.get("code") ?? undefined, error: params.get("error") ?? undefined }
        return purpose === "security" ? api.auth.confirmProvider(input) : completeSso({ ...input, purpose })
      })()
    }
    operation.current.then((next) => {
      if (!active) return
      if (next && "mfaRequired" in next) { setChallenge(next); setBusy(false); return }
      if (next?.kind === "mfa_enrollment") { setEnrollment(next); setBusy(false); return }
      if (next?.kind === "passkey_enrollment") { setPasskey(next); setBusy(false); return }
      if (next?.kind === "provider_link") { continueProviderRequest(next.url, "link", destination.current); return }
      router.replace(destination.current)
    }).catch((cause: unknown) => {
      if (!active) return
      setError(cause instanceof Error ? cause.message : "Sign in failed. Start again.")
      setBusy(false)
    })
    return () => { active = false }
  }, [provider, completeSso, router])

  const verifyFactor = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!challenge) return
    if (Date.parse(challenge.expiresAt) <= Date.now()) { setError("This challenge expired. Return to sign in and start again."); return }
    setBusy(true)
    setError(null)
    try {
      await completeMfa(challenge.challengeToken, code.trim())
      setCode("")
      router.replace(destination.current)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Verification failed")
      setBusy(false)
    }
  }

  const enrollPasskey = async () => {
    if (!passkey) return
    if (Date.parse(passkey.expiresAt) <= Date.now()) {
      setPasskey(null)
      setError("This passkey request expired. Return to security settings and start again.")
      return
    }
    setBusy(true)
    setError(null)
    try {
      const credential = await startRegistration(passkey.options)
      await api.auth.verifyWebauthn(credential)
      setPasskey(null)
      router.replace(destination.current)
    } catch (cause) {
      setPasskey(null)
      setError(cause instanceof Error ? cause.message : "Passkey enrollment failed. Return to security settings and start again.")
      setBusy(false)
    }
  }

  return <main className="flex min-h-screen items-center justify-center bg-background p-4">
    <Card className="w-full max-w-sm border-primary/20 bg-surface shadow-xl">
      <CardContent className="space-y-5 p-6">
        <Lock aria-hidden="true" className="h-8 w-8 text-primary" />
        <h1 className="text-xl font-semibold">{passkey ? "Add your passkey" : enrollment ? "Set up your authenticator" : challenge ? "Verify your sign in" : security ? "Confirm security change" : "Complete provider sign in"}</h1>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {passkey ? <div className="space-y-4">
          <p className="text-sm text-muted-foreground">Your existing provider identity is confirmed. Use your device to create a passkey before {new Date(passkey.expiresAt).toLocaleTimeString()}. Completing this change revokes your other sessions.</p>
          <Button className="w-full" disabled={busy} onClick={() => void enrollPasskey()}>{busy ? "Waiting for device…" : "Continue with device"}</Button>
        </div> : enrollment ? <ProviderMfaSetup enrollment={enrollment} onComplete={() => { setEnrollment(null); router.replace(destination.current) }} /> : challenge ? <form onSubmit={verifyFactor} className="space-y-4">
          <p className="text-sm text-muted-foreground">Your provider identity is verified. Enter your authenticator or a single-use recovery code to finish.</p>
          <label htmlFor="oauth-factor" className="text-sm font-medium">Authenticator or recovery code</label>
          <Input id="oauth-factor" autoFocus autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required />
          <Button className="w-full" type="submit" disabled={busy || !code.trim()}>{busy ? "Verifying…" : "Verify & Sign In"}</Button>
        </form> : busy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Verifying provider response…</p>}
        {!busy && <Link href={security ? "/settings?tab=security" : "/login"} className="inline-block text-sm font-medium text-primary underline underline-offset-4">{security ? "Return to security settings" : "Return to sign in"}</Link>}
      </CardContent>
    </Card>
  </main>
}
