"use client"

import { useEffect, useState } from "react"
import { Link2, Loader2 } from "lucide-react"
import { api, getToken, AUTH_CHANGED_EVENT } from "@/lib/api"
import { continueProviderRequest } from "@/lib/provider-navigation"
import { ProviderConfirmationForm } from "./provider-confirmation-form"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card"

type ProviderStatus = Awaited<ReturnType<typeof api.auth.linkedProviders>>

export function ProviderSettings() {
  const [status, setStatus] = useState<ProviderStatus | null>(null)
  const [provider, setProvider] = useState<"google" | "github" | null>(null)
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const refresh = () => setAttempt((value) => value + 1)
    window.addEventListener(AUTH_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, refresh)
  }, [])

  useEffect(() => {
    if (!getToken()) {
      setStatus(null)
      setProvider(null)
      setPassword("")
      setCode("")
      return
    }
    let active = true
    setError(null)
    api.auth.linkedProviders().then((value) => { if (active) setStatus(value) }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : "Unable to load linked providers")
    })
    return () => { active = false }
  }, [attempt])

  const reset = () => { setProvider(null); setPassword(""); setCode(""); setError(null) }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!provider || !status?.passwordAvailable) return
    setBusy(true)
    setError(null)
    try {
      const { url } = await api.auth.linkProvider({ provider, currentPassword: password, token: status.mfaEnabled ? code.trim() : undefined })
      setPassword("")
      setCode("")
      continueProviderRequest(url, "link")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Provider linking failed")
      setBusy(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle>Linked sign-in providers</CardTitle>
      <CardDescription>Add a verified provider without merging accounts or changing your email. Linking revokes previous login sessions.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-5">
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      {!status ? error ? <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>Retry linked providers</Button>
        : <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading linked providers…</p>
        : <>
          {!status.passwordAvailable && <p className="text-sm text-muted-foreground">First confirm an existing verified provider, then choose the identity to link. A provider session is not a guarantee of fresh password entry.</p>}
          {status.providers.map((entry) => <div key={entry.id} className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-surface p-4">
            <div className="flex items-center gap-3"><Link2 aria-hidden="true" className="h-5 w-5 text-primary" /><div>
              <p className="text-sm font-medium">{entry.name}</p>
              <p className="text-xs text-muted-foreground">{entry.legacy ? "Legacy identity requires verification" : entry.linked ? "Verified identity linked" : "Not linked"}{!entry.configured && " · Provider not configured"}</p>
            </div></div>
            <Button variant="outline" disabled={!entry.configured || busy || (entry.linked && !entry.legacy)} onClick={() => { reset(); setProvider(entry.id) }}>{entry.legacy ? `Verify ${entry.name} identity` : `Link ${entry.name}`}</Button>
          </div>)}
          {provider && !status.passwordAvailable && <ProviderConfirmationForm key={provider} providers={status.providers} mfaEnabled={status.mfaEnabled} action={provider === "google" ? "link_google" : "link_github"} onCancel={reset} />}
          {provider && status.passwordAvailable && <form onSubmit={submit} className="space-y-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
            <p className="text-sm">Confirm your credentials, then choose the provider identity you own. Identities belonging to other FlowMind accounts cannot be transferred.</p>
            <div className="space-y-2"><label htmlFor="link-password" className="text-sm font-medium">Current password for provider linking</label>
              <Input id="link-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} required /></div>
            {status.mfaEnabled && <div className="space-y-2"><label htmlFor="link-factor" className="text-sm font-medium">Authenticator or recovery code for provider linking</label>
              <Input id="link-factor" autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required /></div>}
            <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>{busy ? "Verifying…" : "Continue to provider"}</Button>
              <Button type="button" variant="outline" disabled={busy} onClick={reset}>Cancel</Button></div>
          </form>}
        </>}
    </CardContent>
  </Card>
}
