"use client"

import { useEffect, useState } from "react"
import { Fingerprint, Loader2, Trash2 } from "lucide-react"
import { startRegistration } from "@simplewebauthn/browser"
import { api } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ProviderConfirmationForm } from "./provider-confirmation-form"

type PasskeyState = Awaited<ReturnType<typeof api.auth.passkeys>>

export function PasskeySettings() {
  const [state, setState] = useState<PasskeyState | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [password, setPassword] = useState("")
  const [factor, setFactor] = useState("")
  const [removing, setRemoving] = useState<string | null>(null)
  const [enrolling, setEnrolling] = useState(false)
  const [providers, setProviders] = useState<Awaited<ReturnType<typeof api.auth.linkedProviders>> | null>(null)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      setState(await api.auth.passkeys())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load passkeys")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  const reset = () => {
    setPassword("")
    setFactor("")
    setRemoving(null)
    setEnrolling(false)
    setProviders(null)
  }

  const beginChange = async (id?: string) => {
    if (!state) return
    reset()
    setError(null)
    setBusy(true)
    try {
      if (!state.passwordAvailable) setProviders(await api.auth.linkedProviders())
      if (id) setRemoving(id)
      else setEnrolling(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load provider confirmation")
    } finally {
      setBusy(false)
    }
  }

  const enroll = async () => {
    if (!password || !state?.passwordAvailable) return
    setBusy(true)
    setError(null)
    try {
      const options = await api.auth.registerWebauthn({ currentPassword: password, token: state.mfaEnabled ? factor : undefined })
      const credential = await startRegistration(options)
      await api.auth.verifyWebauthn(credential)
      reset()
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Passkey enrollment failed")
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!removing || !password || !state) return
    setBusy(true)
    setError(null)
    try {
      await api.auth.removePasskey({ id: removing, currentPassword: password, token: state.mfaEnabled ? factor : undefined })
      reset()
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Passkey removal failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Passkeys</CardTitle>
        <CardDescription>Use a device passkey for sign-in. Adding or removing one revokes your other sessions.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
        {loading ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading passkeys…</p>
        ) : !state ? (
          <Button variant="outline" onClick={() => void load()}>Retry passkeys</Button>
        ) : (
          <>
            {state.credentials.length === 0 ? (
              <p className="text-sm text-muted-foreground">No passkeys registered.</p>
            ) : (
              <div className="space-y-2">
                {state.credentials.map((credential) => (
                  <div key={credential.id} className="flex items-center gap-3 rounded-lg border bg-surface p-3">
                    <Fingerprint aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{credential.credentialDeviceType === "multiDevice" ? "Synced passkey" : "Device passkey"}</p>
                      <p className="text-xs text-muted-foreground">Added {new Date(credential.createdAt).toLocaleDateString()} · Last used {credential.lastUsedAt ? new Date(credential.lastUsedAt).toLocaleDateString() : "Never"}</p>
                    </div>
                    <Button variant="ghost" size="icon" aria-label="Remove passkey" disabled={busy} onClick={() => void beginChange(credential.id)}>
                      <Trash2 aria-hidden="true" className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
            {!state.passwordAvailable && <p className="text-sm text-muted-foreground">Confirm your existing verified provider identity before adding or removing a passkey. Your local authenticator still applies.</p>}
            {!enrolling && !removing && <Button disabled={busy} onClick={() => void beginChange()}>Add a passkey</Button>}
            {!state.passwordAvailable && providers && enrolling && <ProviderConfirmationForm providers={providers.providers} mfaEnabled={state.mfaEnabled} action="passkey_enroll" onCancel={reset} />}
            {!state.passwordAvailable && providers && removing && <ProviderConfirmationForm providers={providers.providers} mfaEnabled={state.mfaEnabled} action="passkey_remove" targetCredentialId={removing} onCancel={reset} />}
            {state.passwordAvailable && (enrolling || removing) && <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
              <div className="space-y-2">
                <label htmlFor="passkey-password" className="text-sm font-medium">Current password</label>
                <Input id="passkey-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} />
              </div>
              {state.mfaEnabled && <div className="space-y-2">
                <label htmlFor="passkey-factor" className="text-sm font-medium">Authenticator or recovery code</label>
                <Input id="passkey-factor" autoComplete="one-time-code" maxLength={64} value={factor} onChange={(event) => setFactor(event.target.value)} disabled={busy} />
              </div>}
              {removing ? <div className="flex flex-wrap gap-2">
                <Button variant="destructive" onClick={() => void remove()} disabled={busy || !password || (state.mfaEnabled && !factor)}>{busy ? "Removing…" : "Confirm removal"}</Button>
                <Button variant="outline" onClick={reset} disabled={busy}>Cancel</Button>
              </div> : <div className="flex flex-wrap gap-2">
                <Button onClick={() => void enroll()} disabled={busy || !password || (state.mfaEnabled && !factor)}>{busy ? "Waiting for device…" : "Continue with device"}</Button>
                <Button variant="outline" onClick={reset} disabled={busy}>Cancel</Button>
              </div>}
            </div>}
          </>
        )}
      </CardContent>
    </Card>
  )
}
