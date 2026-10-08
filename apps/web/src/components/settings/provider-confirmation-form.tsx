"use client"

import { useId, useState } from "react"
import { api } from "@/lib/api"
import { continueProviderRequest } from "@/lib/provider-navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

type Status = Awaited<ReturnType<typeof api.auth.linkedProviders>>
type Action = Parameters<typeof api.auth.startProviderConfirmation>[0]["action"]

type Props = { providers: Status["providers"]; mfaEnabled: boolean; onCancel: () => void } & (
  | { action: Exclude<Action, "passkey_remove">; targetCredentialId?: never }
  | { action: "passkey_remove"; targetCredentialId: string }
)

export function ProviderConfirmationForm({ providers, mfaEnabled, action, targetCredentialId, onCancel }: Props) {
  const available = providers.filter((provider) => provider.linked && provider.configured)
  const id = useId()
  const [provider, setProvider] = useState<"google" | "github">(available[0]?.id ?? "google")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const proof = { provider, token: mfaEnabled ? code.trim() : undefined }
      const { url } = await api.auth.startProviderConfirmation(action === "passkey_remove"
        ? { ...proof, action, targetCredentialId }
        : { ...proof, action })
      setCode("")
      continueProviderRequest(url, "security")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Provider confirmation failed")
      setBusy(false)
    }
  }

  return <form onSubmit={submit} className="space-y-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
    <p className="text-sm">Confirm the existing verified identity for this security change. Your provider may use its existing session without asking for a password. {mfaEnabled && "An unused local authenticator or recovery code is also required."}</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!available.length ? <p role="alert" className="text-sm text-muted-foreground">No configured, verified provider can confirm this account. Legacy identities alone cannot authorize security changes.</p> : <>
      <div className="space-y-2"><label htmlFor={`${id}-provider`} className="text-sm font-medium">Existing verified provider</label>
        <select id={`${id}-provider`} value={provider} onChange={(event) => setProvider(event.target.value as "google" | "github")} disabled={busy} className="h-10 w-full rounded-md border bg-background px-3 text-sm">
          {available.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select></div>
      {mfaEnabled && <div className="space-y-2"><label htmlFor={`${id}-code`} className="text-sm font-medium">Unused authenticator or recovery code</label>
        <Input id={`${id}-code`} autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required /></div>}
    </>}
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || !available.length}>{busy ? "Verifying…" : "Confirm with provider"}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form>
}
