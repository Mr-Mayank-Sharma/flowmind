"use client"

import { useEffect, useState } from "react"
import { Shield, Loader2, Copy } from "lucide-react"
import { api } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card"
import { ProviderConfirmationForm } from "./provider-confirmation-form"

type Setup = Awaited<ReturnType<typeof api.auth.setupMfa>>

export function MfaSettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [passwordAvailable, setPasswordAvailable] = useState<boolean | null>(null)
  const [providers, setProviders] = useState<Awaited<ReturnType<typeof api.auth.linkedProviders>> | null>(null)
  const [action, setAction] = useState<"enable" | "disable" | null>(null)
  const [setup, setSetup] = useState<Setup | null>(null)
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setError(null)
    api.auth.getMfaStatus().then((status) => { if (!cancelled) { setEnabled(status.enabled); setPasswordAvailable(status.passwordAvailable) } }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : "Unable to load security settings")
    })
    return () => { cancelled = true }
  }, [attempt])

  const resetForm = () => { setPassword(""); setCode(""); setSetup(null); setProviders(null); setAction(null); setError(null) }
  const beginAction = async (nextAction: "enable" | "disable") => {
    setAction(nextAction)
    if (passwordAvailable !== false) return
    setBusy(true)
    setError(null)
    try { setProviders(await api.auth.linkedProviders()) }
    catch (cause) { setAction(null); setError(cause instanceof Error ? cause.message : "Unable to load linked providers") }
    finally { setBusy(false) }
  }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (action === "disable") {
        await api.auth.disableMfa({ currentPassword: password, token: code.trim() })
        setEnabled(false)
        resetForm()
        return
      }
      if (!setup) { setSetup(await api.auth.setupMfa(password)); return }
      const result = await api.auth.confirmMfa({ currentPassword: password, token: code.trim() })
      setEnabled(true)
      setRecoveryCodes(result.recoveryCodes)
      setCopied(false)
      resetForm()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Security change failed") }
    finally { setBusy(false) }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Multi-Factor Authentication</CardTitle>
        <CardDescription>Protect your account with an authenticator app and single-use recovery codes.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
        {enabled === null || passwordAvailable === null ? (
          error ? <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>Retry security settings</Button>
            : <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading security settings…</p>
        ) : recoveryCodes ? (
          <div className="space-y-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
            <h3 className="font-semibold">Save your recovery codes</h3>
            <p className="text-sm text-muted-foreground">These codes are shown only once. Store them in your password manager. Each code replaces one authenticator code and can be used once. All previous login sessions have been revoked.</p>
            <ul aria-label="Recovery codes" className="grid gap-2 font-mono text-xs sm:grid-cols-2">
              {recoveryCodes.map((value) => <li key={value} className="break-all rounded bg-background p-2">{value}</li>)}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={async () => {
                try { await navigator.clipboard.writeText(recoveryCodes.join("\n")); setCopied(true) }
                catch { setError("Clipboard unavailable. Select and copy the codes before continuing.") }
              }}><Copy className="mr-2 h-4 w-4" />{copied ? "Copied" : "Copy recovery codes"}</Button>
              <Button onClick={() => { setRecoveryCodes(null); setError(null) }}>I saved my recovery codes</Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-surface p-4">
              <div className="flex items-center gap-3"><Shield className="h-5 w-5 text-primary" /><p className="text-sm font-medium">Authenticator {enabled ? "enabled" : "not enabled"}</p></div>
               {!action && <Button variant="outline" disabled={busy || passwordAvailable === null} onClick={() => void beginAction(enabled ? "disable" : "enable")}>{enabled ? "Disable authenticator" : "Set up authenticator"}</Button>}
             </div>
              {action && passwordAvailable === false && !providers && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading linked providers…</p>}
              {action && passwordAvailable === false && providers && <ProviderConfirmationForm providers={providers.providers} mfaEnabled={enabled} action={action === "enable" ? "mfa_enroll" : "mfa_disable"} onCancel={resetForm} />}
              {action && passwordAvailable === true && <form onSubmit={submit} className="space-y-4 rounded-lg border p-4">
              <div className="space-y-2">
                <label htmlFor="mfa-password" className="text-sm font-medium">Current password for security changes</label>
                <Input id="mfa-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={busy} />
              </div>
              {setup && <div className="space-y-2">
                <p className="text-sm">Add a time-based account in your authenticator app using this setup key:</p>
                <code aria-label="Authenticator setup key" className="block break-all rounded bg-muted p-3 font-mono text-sm">{setup.secret}</code>
                <p className="text-xs text-muted-foreground">FlowMind · six digits · 30-second period. Setup expires at {new Date(setup.expiresAt).toLocaleTimeString()}.</p>
              </div>}
              {(setup || action === "disable") && <div className="space-y-2">
                <label htmlFor="mfa-setting-code" className="text-sm font-medium">{setup ? "Verification code" : "Authenticator or recovery code"}</label>
                <Input id="mfa-setting-code" autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} required disabled={busy} />
                <p className="text-xs text-muted-foreground">This change revokes every previous login session. Your verified browser receives a new session.</p>
              </div>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={busy}>{busy ? "Verifying…" : action === "disable" ? "Confirm disable" : setup ? "Verify & Enable" : "Continue setup"}</Button>
                <Button type="button" variant="outline" onClick={resetForm} disabled={busy}>Cancel</Button>
              </div>
            </form>}
          </>
        )}
      </CardContent>
    </Card>
  )
}
