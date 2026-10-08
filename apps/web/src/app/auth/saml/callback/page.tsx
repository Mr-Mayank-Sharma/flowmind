"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Building2, Loader2 } from "lucide-react"
import { useAuth } from "@/hooks/use-auth"
import { type MfaChallenge } from "@/lib/api"
import { internalAuthRedirect } from "@/lib/auth-redirect"
import { parseSamlCallback } from "@/lib/saml-navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent } from "@/components/ui/card"

type SamlOperation = {
  state: string
  purpose: "login" | "link"
  destination: string
  promise: Promise<MfaChallenge | undefined>
  settled: boolean
}

let pendingSamlOperation: SamlOperation | null = null

export default function SamlCallbackPage() {
  const router = useRouter()
  const { completeSaml, completeMfa } = useAuth()
  const operation = useRef<Promise<MfaChallenge | undefined> | null>(null)
  const destination = useRef("/home")
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null)
  const [linking, setLinking] = useState(false)
  const [code, setCode] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    let active = true
    const rejectChangedFragment = () => {
      active = false
      window.history.replaceState(window.history.state, "", window.location.pathname)
      setChallenge(null)
      setCode("")
      setError("Invalid or expired organization sign-in callback. Return to sign in and start again.")
      setBusy(false)
    }
    window.addEventListener("hashchange", rejectChangedFragment)
    if (!operation.current) {
      const callback = { search: window.location.search, hash: window.location.hash }
      window.history.replaceState(window.history.state, "", window.location.pathname)
      try {
        const proof = callback.search || callback.hash ? parseSamlCallback(callback) : null
        const pending = proof
          ? pendingSamlOperation?.state === proof.state && !pendingSamlOperation.settled
            ? pendingSamlOperation
            : (() => {
              const hint = sessionStorage.getItem(`flowmind-saml-purpose:${proof.state}`)
              const purpose = hint === "link" ? "link" : "login"
              const next: SamlOperation = {
                state: proof.state,
                purpose,
                destination: internalAuthRedirect(sessionStorage.getItem(`flowmind-saml-return:${proof.state}`)),
                promise: Promise.resolve().then(() => completeSaml({ ...proof, purpose })),
                settled: false,
              }
              pendingSamlOperation = next
              void next.promise.then(() => { next.settled = true }, () => { next.settled = true })
              sessionStorage.removeItem(`flowmind-saml-purpose:${proof.state}`)
              sessionStorage.removeItem(`flowmind-saml-return:${proof.state}`)
              return next
            })()
          : pendingSamlOperation && !pendingSamlOperation.settled ? pendingSamlOperation : null
        if (!pending) throw new Error("Invalid or expired organization sign-in callback. Return to sign in and start again.")
        destination.current = pending.destination
        setLinking(pending.purpose === "link")
        operation.current = pending.promise
      } catch (cause) {
        operation.current = Promise.reject(cause)
        void operation.current.catch(() => undefined)
      }
    }
    operation.current.then((next) => {
      if (!active) return
      if (next) { setChallenge(next); setBusy(false); return }
      router.replace(destination.current)
    }).catch((cause: unknown) => {
      if (!active) return
      setError(cause instanceof Error ? cause.message : "Organization sign in failed. Start again.")
      setBusy(false)
    })
    return () => {
      active = false
      window.removeEventListener("hashchange", rejectChangedFragment)
    }
  }, [completeSaml, router])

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

  return <main className="flex min-h-screen items-center justify-center bg-background p-4">
    <Card className="w-full max-w-sm border-primary/20 bg-surface shadow-xl">
      <CardContent className="space-y-5 p-6">
        <Building2 aria-hidden="true" className="h-8 w-8 text-primary" />
        <h1 className="text-xl font-semibold">{challenge ? "Verify your organization sign in" : linking ? "Link organization identity" : "Complete organization sign in"}</h1>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {challenge ? <form onSubmit={verifyFactor} className="space-y-4">
          <p className="text-sm text-muted-foreground">Your organization identity is verified. Your FlowMind authenticator or an unused recovery code is still required.</p>
          <label htmlFor="saml-factor" className="text-sm font-medium">Authenticator or recovery code</label>
          <Input id="saml-factor" autoFocus autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required />
          <Button className="w-full" type="submit" disabled={busy || !code.trim()}>{busy ? "Verifying…" : "Verify & Sign In"}</Button>
        </form> : busy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Verifying organization response…</p>}
        {!busy && <Link href={linking ? "/settings?tab=security" : "/login"} className="inline-block text-sm font-medium text-primary underline underline-offset-4">{linking ? "Return to security settings" : "Return to sign in"}</Link>}
      </CardContent>
    </Card>
  </main>
}
