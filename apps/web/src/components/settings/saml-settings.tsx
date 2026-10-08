"use client"

import { useEffect, useState } from "react"
import { Building2, Loader2 } from "lucide-react"
import { api, getToken, AUTH_CHANGED_EVENT, type SamlConfig, type SamlOrganization, type SamlSettingsResponse } from "@/lib/api"
import { continueSamlRequest } from "@/lib/saml-navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card"

const emptyConfig: SamlConfig = { idpEntityId: "", idpSsoUrl: "", idpCertificate: "", attributeMapping: { email: "email", name: "name" } }
type AccountStatus = Pick<Awaited<ReturnType<typeof api.auth.linkedProviders>>, "passwordAvailable" | "mfaEnabled">

function SamlOwnerForm({ organization, onSaved, onCancel }: { organization: SamlOrganization; onSaved: () => void; onCancel: () => void }) {
  const [settings, setSettings] = useState<SamlSettingsResponse | null>(null)
  const [config, setConfig] = useState<SamlConfig>(emptyConfig)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setError(null)
    api.auth.samlSettings(organization.id).then((value) => {
      if (!active) return
      setSettings(value)
      setConfig(value.config ?? emptyConfig)
    }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "Unable to load organization configuration") })
    return () => { active = false }
  }, [organization.id, attempt])

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.auth.setupSaml({ orgId: organization.id, ...config })
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save organization configuration")
      setBusy(false)
    }
  }

  return <section aria-label={`Configure ${organization.name} SAML`} className="space-y-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
    <h3 className="text-sm font-semibold">Configure {organization.name} SAML</h3>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!settings ? <>
      {error ? <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>Retry organization configuration</Button> : <p role="status" className="text-sm text-muted-foreground">Loading organization configuration…</p>}
      <Button type="button" variant="outline" onClick={onCancel}>Cancel configuration</Button>
    </> : <>
      <p className="text-xs text-muted-foreground">Only organization owners can view or change this configuration. Changes invalidate pending sign-in requests.</p>
      <dl className="space-y-3 rounded-lg border bg-surface p-3 text-xs">
        <div><dt className="font-medium">Organization ID to share</dt><dd className="break-all font-mono">{organization.id}</dd></div>
        <div><dt className="font-medium">Service provider entity ID</dt><dd className="break-all font-mono">{settings.entityId}</dd></div>
        <div><dt className="font-medium">Assertion consumer URL</dt><dd className="break-all font-mono">{settings.acsUrl}</dd></div>
        <div><dt className="font-medium">Service provider metadata URL</dt><dd className="break-all font-mono">{settings.metadataUrl}</dd></div>
      </dl>
      <form onSubmit={save} className="space-y-4">
        <div className="space-y-2"><label htmlFor="saml-idp-entity" className="text-sm font-medium">Identity provider entity ID</label>
          <Input id="saml-idp-entity" autoComplete="off" maxLength={1024} value={config.idpEntityId} onChange={(event) => setConfig((value) => ({ ...value, idpEntityId: event.target.value }))} disabled={busy} required /></div>
        <div className="space-y-2"><label htmlFor="saml-idp-url" className="text-sm font-medium">Identity provider sign-in URL</label>
          <Input id="saml-idp-url" type="url" autoComplete="off" maxLength={2048} value={config.idpSsoUrl} onChange={(event) => setConfig((value) => ({ ...value, idpSsoUrl: event.target.value }))} disabled={busy} required /></div>
        <div className="space-y-2"><label htmlFor="saml-idp-certificate" className="text-sm font-medium">Identity provider signing certificate</label>
          <textarea id="saml-idp-certificate" rows={6} autoComplete="off" spellCheck={false} maxLength={16384} value={config.idpCertificate} onChange={(event) => setConfig((value) => ({ ...value, idpCertificate: event.target.value }))} disabled={busy} required className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" />
          <p className="text-xs text-muted-foreground">Paste the public RSA signing certificate, never a private key. HTTPS redirect binding and signed responses and assertions are required.</p></div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><label htmlFor="saml-email-attribute" className="text-sm font-medium">Email attribute name</label>
            <Input id="saml-email-attribute" autoComplete="off" maxLength={200} value={config.attributeMapping.email} onChange={(event) => setConfig((value) => ({ ...value, attributeMapping: { ...value.attributeMapping, email: event.target.value } }))} disabled={busy} required /></div>
          <div className="space-y-2"><label htmlFor="saml-name-attribute" className="text-sm font-medium">Display name attribute name</label>
            <Input id="saml-name-attribute" autoComplete="off" maxLength={200} value={config.attributeMapping.name} onChange={(event) => setConfig((value) => ({ ...value, attributeMapping: { ...value.attributeMapping, name: event.target.value } }))} disabled={busy} required /></div>
        </div>
        <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save organization SSO"}</Button>
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>Cancel configuration</Button></div>
      </form>
    </>}
  </section>
}

export function SamlSettings() {
  const [organizations, setOrganizations] = useState<SamlOrganization[] | null>(null)
  const [account, setAccount] = useState<AccountStatus | null>(null)
  const [linking, setLinking] = useState<SamlOrganization | null>(null)
  const [editing, setEditing] = useState<SamlOrganization | null>(null)
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const refresh = () => {
      setLinking(null); setEditing(null); setPassword(""); setCode(""); setOrganizations(null); setAccount(null)
      setAttempt((value) => value + 1)
    }
    window.addEventListener(AUTH_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, refresh)
  }, [])

  useEffect(() => {
    if (!getToken()) return
    let active = true
    setError(null)
    api.auth.samlOrganizations().then((memberships) => {
       if (!active) return
       setOrganizations(memberships)
    }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "Unable to load organization sign in") })
    return () => { active = false }
  }, [attempt])

  const reset = () => { setLinking(null); setEditing(null); setAccount(null); setPassword(""); setCode(""); setError(null); setMessage(null) }
  const link = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!linking || !account?.passwordAvailable) return
    setBusy(true)
    setError(null)
    try {
      const request = await api.auth.linkSaml({ orgId: linking.id, currentPassword: password, token: account.mfaEnabled ? code.trim() : undefined })
      setPassword("")
      setCode("")
      continueSamlRequest(request, "link")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to link organization identity")
      setBusy(false)
    }
  }

  const startLink = async (organization: SamlOrganization) => {
    reset()
    setLinking(organization)
    setBusy(true)
    setError(null)
    try {
      const status = await api.auth.linkedProviders()
      setAccount({ passwordAvailable: status.passwordAvailable, mfaEnabled: status.mfaEnabled })
    } catch (cause) {
      setLinking(null)
      setError(cause instanceof Error ? cause.message : "Unable to load organization linking")
    } finally {
      setBusy(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle>Organization sign in</CardTitle>
      <CardDescription>Link an exact SAML identity with independent account proof. Email matches never merge accounts, and your FlowMind authenticator still applies.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-5">
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      {message && <p role="status" className="text-sm text-primary">{message}</p>}
      {!organizations ? error ? <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>Retry organization sign in</Button>
        : <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading organizations…</p>
        : <>
          {organizations.length === 0 && <p className="text-sm text-muted-foreground">You are not a member of an organization.</p>}
          {organizations.map((organization) => <div key={organization.id} className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-surface p-4">
            <div className="flex min-w-0 items-center gap-3"><Building2 aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" /><div>
              <p className="text-sm font-medium">{organization.name}</p>
              <p className="text-xs text-muted-foreground">{organization.linked ? "Organization identity linked" : "Identity not linked"}{!organization.configured && " · SAML not configured"}</p>
              <p className="break-all font-mono text-xs text-muted-foreground">{organization.id}</p>
            </div></div>
            <div className="flex flex-wrap gap-2">
               <Button variant="outline" disabled={busy || organization.linked || !organization.configured} onClick={() => startLink(organization)}>Link {organization.name} identity</Button>
              {organization.role === "OWNER" && <Button variant="outline" disabled={busy} onClick={() => { reset(); setEditing(organization) }}>Configure {organization.name} SSO</Button>}
            </div>
          </div>)}
          {account && !account.passwordAvailable && organizations.some((organization) => organization.configured && !organization.linked) && <p className="text-sm text-muted-foreground">Linking an additional organization identity currently requires a FlowMind password. Existing linked organization identities can still sign in.</p>}
          {linking && account && <form onSubmit={link} className="space-y-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
            <p className="text-sm">Confirm your current account, then sign in to {linking.name}. Linking revokes all previous login sessions and does not change your email.</p>
            <div className="space-y-2"><label htmlFor="saml-link-password" className="text-sm font-medium">Current password for organization linking</label>
              <Input id="saml-link-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} required /></div>
            {account.mfaEnabled && <div className="space-y-2"><label htmlFor="saml-link-factor" className="text-sm font-medium">Authenticator or recovery code for organization linking</label>
              <Input id="saml-link-factor" autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} required /></div>}
            <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>{busy ? "Verifying…" : "Continue to organization"}</Button>
              <Button type="button" variant="outline" disabled={busy} onClick={reset}>Cancel organization linking</Button></div>
          </form>}
          {editing && <SamlOwnerForm key={editing.id} organization={editing} onCancel={reset} onSaved={() => { reset(); setMessage("Organization SSO configuration saved"); setAttempt((value) => value + 1) }} />}
        </>}
    </CardContent>
  </Card>
}
