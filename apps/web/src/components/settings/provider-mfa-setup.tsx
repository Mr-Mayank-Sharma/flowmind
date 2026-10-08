"use client"

import { useState } from "react"
import { api, type ProviderMfaEnrollment } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export function ProviderMfaSetup({ enrollment, onComplete }: { enrollment: ProviderMfaEnrollment; onComplete: () => void }) {
  const [code, setCode] = useState("")
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (Date.parse(enrollment.expiresAt) <= Date.now()) { setError("Setup expired. Return to security settings and start again."); return }
    setBusy(true)
    setError(null)
    try {
      const result = await api.auth.confirmProviderMfa({ enrollmentToken: enrollment.enrollmentToken, token: code.trim() })
      setCode("")
      setRecoveryCodes(result.recoveryCodes)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Authenticator confirmation failed") }
    finally { setBusy(false) }
  }

  return <div className="space-y-4">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {recoveryCodes ? <>
      <h2 className="font-semibold">Save your recovery codes</h2>
      <p className="text-sm text-muted-foreground">Store these single-use codes in your password manager before continuing. They will not be shown again. All previous login sessions have been revoked.</p>
      <ul aria-label="Recovery codes" className="space-y-2 font-mono text-xs">{recoveryCodes.map((value) => <li key={value} className="break-all rounded bg-muted p-2">{value}</li>)}</ul>
      <Button onClick={() => { setRecoveryCodes(null); onComplete() }}>I saved my recovery codes</Button>
    </> : <form onSubmit={submit} className="space-y-4">
      <p className="text-sm">Add a time-based account in your authenticator app using this setup key:</p>
      <code aria-label="Authenticator setup key" className="block break-all rounded bg-muted p-3 font-mono text-sm">{enrollment.secret}</code>
      <p className="text-xs text-muted-foreground">FlowMind · six digits · 30-second period. Setup expires at {new Date(enrollment.expiresAt).toLocaleTimeString()}. Reloading discards this setup. Enabling revokes every previous login session.</p>
      <label htmlFor="provider-mfa-code" className="text-sm font-medium">Verification code</label>
      <Input id="provider-mfa-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required />
      <Button type="submit" disabled={busy || !/^\d{6}$/.test(code.trim())}>{busy ? "Verifying…" : "Verify & Enable"}</Button>
    </form>}
  </div>
}
