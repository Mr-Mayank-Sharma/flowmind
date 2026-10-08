"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Eye, EyeOff, Key, Loader2, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api } from "@/lib/api"
import { AUTH_CHANGED_EVENT } from "@/lib/api/core"
import type { ModelProvider, ProviderModelsData } from "@/lib/api/models"
import { canManageProviderKey, captureProviderAccount, isValidProviderKeyDraft } from "@/lib/provider-models"
import { useToast } from "@/hooks/use-toast"

interface ProviderKeyFormProps {
  ownerId: string
  provider: ModelProvider
  onClose: () => void
  onSaved: (isFormCurrent: () => boolean) => Promise<void>
  disabled?: boolean
}

export function ProviderKeyForm({ ownerId, provider, onClose, onSaved, disabled }: ProviderKeyFormProps) {
  const [draft, setDraft] = useState("")
  const [visible, setVisible] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  const cancel = useCallback(() => {
    setDraft("")
    setVisible(false)
    setError(null)
    onClose()
  }, [onClose])

  useEffect(() => {
    mounted.current = true
    const isOwnerCurrent = captureProviderAccount(ownerId)
    const clearChangedAccount = () => { if (!isOwnerCurrent()) cancel() }
    window.addEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
    window.addEventListener("storage", clearChangedAccount)
    return () => {
      mounted.current = false
      window.removeEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
      window.removeEventListener("storage", clearChangedAccount)
    }
  }, [ownerId, cancel])

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending || disabled) return
    if (!isValidProviderKeyDraft(draft)) {
      setError("Enter a nonempty key of at most 4096 characters without control characters.")
      return
    }
    const isOwnerCurrent = captureProviderAccount(ownerId)
    if (!isOwnerCurrent()) { cancel(); return }
    const apiKey = draft
    setDraft("")
    setVisible(false)
    setError(null)
    setPending(true)
    const isCurrent = () => mounted.current && isOwnerCurrent()
    try {
      const result = await api.models.setProviderKey(provider.id, apiKey)
      if (!isCurrent()) return
      if (!result.success) throw new Error("Save failed")
      await onSaved(isCurrent)
    } catch {
      if (isCurrent()) setError("Could not save the personal key. Its draft has been cleared; enter it again to retry.")
    } finally {
      if (isCurrent()) setPending(false)
    }
  }

  return (
    <form aria-label={`${provider.name} personal key`} onSubmit={save} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel() }
    }} className="space-y-3">
      <p className="text-xs text-muted-foreground">Stored encrypted for your account. Saving does not verify the key with the provider.</p>
      <label className="block text-xs font-medium" htmlFor={`provider-key-${provider.id}`}>{provider.name} personal API key</label>
      <div className="flex gap-1">
        <Input id={`provider-key-${provider.id}`} type={visible ? "text" : "password"} value={draft}
          onChange={event => setDraft(event.target.value)} autoComplete="off" spellCheck={false} maxLength={4096}
          disabled={pending || disabled} className="h-8 text-xs" />
        <Button type="button" variant="ghost" size="icon" aria-label={`${visible ? "Hide" : "Show"} ${provider.name} key`}
          disabled={pending || disabled} onClick={() => setVisible(value => !value)} className="h-8 w-8 shrink-0">
          {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </Button>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending || disabled || !draft.trim()} className="h-7 text-xs gap-1">
          {pending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Key className="h-3 w-3" />} Save personal key
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={cancel} className="h-7 text-xs">Cancel</Button>
      </div>
    </form>
  )
}

interface ProviderCredentialControlsProps {
  ownerId: string
  provider: ModelProvider
  editing: boolean
  onEdit: (editing: boolean) => void
  refresh: () => Promise<ProviderModelsData | null>
  disabled?: boolean
}

export function ProviderCredentialControls({ ownerId, provider, editing, onEdit, refresh, disabled }: ProviderCredentialControlsProps) {
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  const { toast } = useToast()
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  if (!canManageProviderKey(provider)) return null

  const saved = async (isFormCurrent: () => boolean) => {
    const isOwnerCurrent = captureProviderAccount(ownerId)
    const data = await refresh()
    if (!mounted.current || !isFormCurrent() || !isOwnerCurrent() || !data) return
    onEdit(false)
    toast({ title: "Personal key saved", description: "Stored encrypted. Provider acceptance has not been tested.", variant: "success" })
  }

  const remove = async () => {
    const isOwnerCurrent = captureProviderAccount(ownerId)
    if (pending || disabled || !isOwnerCurrent()) return
    const isCurrent = () => mounted.current && isOwnerCurrent()
    setPending(true)
    setError(null)
    try {
      const result = await api.models.removeProviderKey(provider.id)
      if (!isCurrent()) return
      if (!result.success) throw new Error("Remove failed")
      setConfirming(false)
      const data = await refresh()
      if (!isCurrent() || !data) return
      const status = data.providers.find(item => item.id === provider.id)
      toast({ title: "Personal key removed", description: status?.source === "operator" ? "Operator-funded access remains enabled by the administrator." : "Current provider status has been refreshed.", variant: "success" })
    } catch {
      if (isCurrent()) setError("Could not remove the personal key. Refresh its status before retrying.")
    } finally {
      if (isCurrent()) setPending(false)
    }
  }

  return (
    <div className="space-y-2 pt-3 border-t border-border">
      {provider.executionSupport === "setup-required" && <p className="text-xs text-muted-foreground">A saved key alone cannot enable this provider; its adapter needs additional setup.</p>}
      {provider.executionSupport === "media" && <p className="text-xs text-muted-foreground">Remote image and audio inference, separate from keyless local models.</p>}
      {editing ? (
        <ProviderKeyForm key={`${ownerId}:${provider.id}`} ownerId={ownerId} provider={provider} onClose={() => onEdit(false)} onSaved={saved} disabled={disabled} />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={disabled || pending} onClick={() => { setConfirming(false); setError(null); onEdit(true) }} className="h-7 text-xs gap-1">
            <Key className="h-3 w-3" /> {provider.personalState === "missing" ? "Add personal key" : "Replace personal key"}
          </Button>
          {provider.personalState !== "missing" && <Button variant="ghost" size="sm" disabled={disabled || pending} aria-label={`Remove ${provider.name} personal key`}
            onClick={() => { onEdit(false); setConfirming(true); setError(null) }} className="h-7 text-xs gap-1"><Trash2 className="h-3 w-3" /> Remove</Button>}
        </div>
      )}
      {confirming && <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" aria-label={`Confirm ${provider.name} key removal`}>
        <p className="text-xs">Remove only your personal {provider.name} key?</p>
        <p className="text-xs text-muted-foreground">{provider.operatorFallbackEnabled ? "Operator fallback is enabled. If an administrator key is configured, removing your key may activate operator-funded access." : "Operator fallback is disabled. Subsequent cloud requests will require a personal key."} An already dispatched request may finish.</p>
        <div className="flex gap-2">
          <Button size="sm" variant="destructive" disabled={pending || disabled} onClick={() => void remove()} className="h-7 text-xs">Confirm removal</Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)} className="h-7 text-xs">Cancel removal</Button>
        </div>
      </div>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
