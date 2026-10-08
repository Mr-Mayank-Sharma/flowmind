"use client"

import { useEffect, useRef, useState } from "react"
import { Check, ChevronDown, Cloud, HardDrive, Key, RefreshCw } from "lucide-react"
import { useAuth } from "@/hooks/use-auth"
import { ProviderKeyForm } from "@/components/models/provider-credential-controls"
import { Button } from "@/components/ui/button"
import { useProviderModels } from "@/hooks/use-provider-models"
import { AUTH_CHANGED_EVENT } from "@/lib/api/core"
import type { ModelSelection } from "@/lib/api/models"
import { canUseTextProvider, captureProviderAccount, modelSelectionEquals, providerStatusLabel } from "@/lib/provider-models"

interface ModelSelectorProps {
  selectedModel: ModelSelection | null
  onModelChange: (model: ModelSelection | null) => void
  disabled?: boolean
}

export function ModelSelector({ selectedModel, onModelChange, disabled }: ModelSelectorProps) {
  const { user } = useAuth()
  const ownerId = user?.id
  const { data, loading, error, refresh } = useProviderModels()
  const [open, setOpen] = useState(false)
  const [credentialSelection, setCredentialSelection] = useState<ModelSelection | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => { setOpen(false); setCredentialSelection(null); trigger.current?.focus() }

  useEffect(() => {
    setOpen(false)
    setCredentialSelection(null)
    if (!ownerId) return
    const isOwnerCurrent = captureProviderAccount(ownerId)
    const clearChangedAccount = () => {
      if (isOwnerCurrent()) return
      setOpen(false)
      setCredentialSelection(null)
    }
    window.addEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
    window.addEventListener("storage", clearChangedAccount)
    return () => {
      window.removeEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
      window.removeEventListener("storage", clearChangedAccount)
    }
  }, [ownerId])

  const models = [
    ...(data?.localModels.map(model => ({ modelId: model.id, providerId: model.providerId, name: model.name })) ?? []),
    ...(data?.registryModels.filter(model => model.providerId !== "ollama").map(model => ({ modelId: model.id, providerId: model.providerId, name: model.name })) ?? []),
  ]
  const selected = models.find(model => modelSelectionEquals(model, selectedModel))
  const credentialProvider = data?.providers.find(provider => provider.id === credentialSelection?.providerId)
  const select = (model: ModelSelection) => {
    if (!user || loading || !captureProviderAccount(user.id)()) return
    const provider = data?.providers.find(item => item.id === model.providerId)
    if (!provider || !["text", "local"].includes(provider.executionSupport)) return
    if (!canUseTextProvider(provider)) { setCredentialSelection(model); return }
    onModelChange({ modelId: model.modelId, providerId: model.providerId })
    close()
  }

  const saved = async (isFormCurrent: () => boolean) => {
    if (!user || !credentialSelection || !isFormCurrent()) return
    const isOwnerCurrent = captureProviderAccount(user.id)
    const target = { ...credentialSelection }
    const updated = await refresh()
    if (!isFormCurrent() || !isOwnerCurrent() || !updated) return
    const provider = updated.providers.find(item => item.id === target.providerId)
    if (!provider || !canUseTextProvider(provider)) return
    onModelChange(target)
    close()
  }

  return (
    <div className="relative">
      <button ref={trigger} type="button" aria-label="Choose model" aria-haspopup="dialog" aria-expanded={open} disabled={disabled}
        onClick={() => { if (open) close(); else { setOpen(true); void refresh() } }}
        className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium rounded-md bg-accent text-accent-foreground hover:bg-accent/80 disabled:opacity-50">
        {selectedModel?.providerId === "ollama" || !selectedModel ? <HardDrive className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
        <span className="max-w-[130px] truncate">{selected ? `${selected.name} · ${selected.providerId}` : selectedModel ? `${selectedModel.modelId} · ${selectedModel.providerId}` : "Default local model"}</span>
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && <>
        <button type="button" aria-label="Close model selector" className="fixed inset-0 z-10 cursor-default" onClick={close} />
        <div role="dialog" aria-label="Choose inference model" onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); close() } }}
          className="absolute bottom-full right-0 mb-2 z-20 w-80 rounded-lg border border-border bg-surface shadow-lg overflow-hidden">
          <div className="p-3 border-b border-border flex items-center justify-between"><p className="text-xs font-medium">{credentialProvider ? `Personal key for ${credentialProvider.name}` : "Choose model"}</p>
            <Button type="button" variant="ghost" size="icon" aria-label="Refresh model choices" disabled={loading} onClick={() => void refresh()} className="h-6 w-6"><RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} /></Button>
          </div>
          {error && <p role="alert" className="p-3 text-xs text-destructive">{error}</p>}
          {credentialProvider && user ? <div className="p-3"><ProviderKeyForm key={`${user.id}:${credentialProvider.id}`} ownerId={user.id} provider={credentialProvider} onClose={() => setCredentialSelection(null)} onSaved={saved} disabled={loading} /></div> : (
            <div className="max-h-72 overflow-y-auto p-2">
              <button type="button" disabled={loading || !data} onClick={() => { onModelChange(null); close() }} className="w-full rounded px-2 py-2 text-xs text-left hover:bg-accent disabled:opacity-50">Default installed local model {selectedModel === null && <Check className="inline h-3 w-3" />}</button>
              {loading && <p className="px-2 py-3 text-xs text-muted-foreground">Refreshing owner-scoped status...</p>}
              {models.map(model => {
                const provider = data?.providers.find(item => item.id === model.providerId)
                if (!provider) return null
                const supported = provider.executionSupport === "text" || provider.executionSupport === "local"
                return <button type="button" key={`${model.providerId}:${model.modelId}`} aria-label={`${model.name} · ${provider.name} · ${providerStatusLabel(provider)}`}
                  disabled={loading || !supported} onClick={() => select(model)} className="flex items-start gap-2 w-full rounded px-2 py-2 text-xs text-left hover:bg-accent disabled:opacity-50">
                  {model.providerId === "ollama" ? <HardDrive className="h-3 w-3 mt-0.5 shrink-0" /> : <Cloud className="h-3 w-3 mt-0.5 shrink-0" />}
                  <span className="flex-1 min-w-0"><span className="block truncate">{model.name} · {provider.name}</span><span className="text-[10px] text-muted-foreground">{providerStatusLabel(provider)}</span></span>
                  {!canUseTextProvider(provider) && supported ? <Key className="h-3 w-3 mt-0.5 shrink-0" /> : modelSelectionEquals(selectedModel, model) && <Check className="h-3 w-3 mt-0.5 shrink-0" />}
                </button>
              })}
              {data && data.localModels.length === 0 && <p className="px-2 py-2 text-[10px] text-muted-foreground">No installed local models. Choosing a cloud model never happens automatically.</p>}
            </div>
          )}
        </div>
      </>}
    </div>
  )
}
