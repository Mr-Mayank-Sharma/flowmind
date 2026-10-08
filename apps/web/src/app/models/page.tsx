"use client"

import { useEffect, useRef, useState } from "react"
import { Bot, Brain, Cloud, Download, HardDrive, Loader2, Microscope, RefreshCw, Search, Sparkles, Trash2, Wifi, WifiOff, Wind, Zap } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Skeleton } from "@/components/ui/skeleton"
import { ProviderCredentialControls } from "@/components/models/provider-credential-controls"
import { useAuth } from "@/hooks/use-auth"
import { useProviderModels } from "@/hooks/use-provider-models"
import { useToast } from "@/hooks/use-toast"
import { api } from "@/lib/api"
import { captureProviderAccount, providerStatusLabel } from "@/lib/provider-models"
import { cn } from "@/lib/utils"

const providerIcons: Record<string, React.ElementType> = { ollama: Bot, openai: Brain, anthropic: Sparkles, google: Microscope, mistral: Wind, groq: Zap }
const providerColors: Record<string, string> = { ollama: "border-emerald-500/30", openai: "border-green-500/30", anthropic: "border-purple-500/30", google: "border-blue-500/30", mistral: "border-cyan-500/30", groq: "border-orange-500/30" }

export default function ModelsPage() {
  const { user } = useAuth()
  const { data, loading, error, refresh } = useProviderModels()
  const [editingProvider, setEditingProvider] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [pullName, setPullName] = useState("")
  const [pulling, setPulling] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const mounted = useRef(false)
  const { toast } = useToast()

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setEditingProvider(null); setSearchQuery(""); setPullName(""); setPulling(false); setDeleting(null) }, [user?.id])

  const localModels = data?.localModels ?? []
  const providers = data?.providers ?? []
  const registryModels = data?.registryModels.filter(model => model.providerId !== "ollama") ?? []
  const results = localModels.filter(model => model.name.toLowerCase().includes(searchQuery.trim().toLowerCase()))
  const handlePull = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!user || !pullName.trim() || pulling) return
    const isOwnerCurrent = captureProviderAccount(user.id)
    if (!isOwnerCurrent()) return
    const name = pullName.trim()
    setPulling(true)
    try {
      await api.models.pullModel(name)
      if (!mounted.current || !isOwnerCurrent()) return
      const updated = await refresh()
      if (!mounted.current || !isOwnerCurrent() || !updated) return
      const installed = updated.localModels.some(model => model.name === name || model.name === `${name}:latest`)
      toast({ title: installed ? "Model listed as installed" : "Model is not listed as installed", variant: installed ? "success" : "error" })
    } catch {
      if (mounted.current && isOwnerCurrent()) toast({ title: "Local model operation failed", variant: "error" })
    } finally {
      if (mounted.current && isOwnerCurrent()) setPulling(false)
    }
  }

  const handleDelete = async (name: string) => {
    if (!user || deleting || !window.confirm(`Delete the installed local model ${name}?`)) return
    const isOwnerCurrent = captureProviderAccount(user.id)
    if (!isOwnerCurrent()) return
    setDeleting(name)
    try {
      const result = await api.models.deleteModel(name)
      if (!mounted.current || !isOwnerCurrent()) return
      if (!result.success) throw new Error("Deletion failed")
      const updated = await refresh()
      if (!mounted.current || !isOwnerCurrent() || !updated) return
      const removed = !updated.localModels.some(model => model.name === name)
      toast({ title: removed ? "Model no longer listed as installed" : "Model is still listed as installed", variant: removed ? "success" : "error" })
    } catch {
      if (mounted.current && isOwnerCurrent()) toast({ title: "Local model operation failed", variant: "error" })
    } finally {
      if (mounted.current && isOwnerCurrent()) setDeleting(null)
    }
  }

  return (
    <div className="min-h-screen bg-background p-6">
      <div className="max-w-7xl mx-auto">
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Model Hub</h1>
            <p className="text-sm text-muted-foreground mt-1">{loading ? "Refreshing provider status..." : `${localModels.length} installed local models · ${providers.length} providers`}</p>
          </div>
          <div className="flex items-center gap-3">
            {data && <Badge variant={data.runtimeHealth.online ? "secondary" : "outline"} className="gap-1">
              {data.runtimeHealth.online ? <Wifi className="h-3 w-3 text-emerald-500" /> : <WifiOff className="h-3 w-3" />}
              Ollama {data.runtimeHealth.online ? "reachable" : "unreachable"}
            </Badge>}
            <Button variant="ghost" size="icon" aria-label="Refresh provider status" disabled={loading} className="h-7 w-7" onClick={() => void refresh()}>
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            </Button>
          </div>
        </div>
        {error && <p role="alert" className="mb-6 text-sm text-destructive">{error}</p>}
        <Tabs defaultValue="providers" className="space-y-6">
          <TabsList>
            <TabsTrigger value="providers">Providers</TabsTrigger>
            <TabsTrigger value="local">Local Models ({localModels.length})</TabsTrigger>
            <TabsTrigger value="search">Search</TabsTrigger>
          </TabsList>
          <TabsContent value="providers" className="space-y-6">
            <p className="text-xs text-muted-foreground">Personal cloud keys are required by default. Saved keys are not verified here. Operator-funded access appears only when an administrator explicitly enables it.</p>
            <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
              {loading && !data ? Array.from({ length: 5 }, (_, index) => (
                <Card key={index}><CardHeader><Skeleton className="h-5 w-32" /></CardHeader><CardContent><Skeleton className="h-20 w-full" /></CardContent></Card>
              )) : providers.map(provider => {
                const Icon = providerIcons[provider.id] ?? Bot
                const models = provider.id === "ollama"
                  ? localModels.map(model => ({ id: model.id, name: model.name, context: undefined }))
                  : registryModels.filter(model => model.providerId === provider.id)
                return (
                  <Card key={`${user?.id}:${provider.id}`} data-testid={`provider-${provider.id}`} className={cn("hover:border-primary/40 transition-colors", providerColors[provider.id] ?? "border-border")}>
                    <CardHeader className="pb-3">
                      <div className="flex items-start gap-3">
                        <Icon className="h-6 w-6 shrink-0" />
                        <div className="min-w-0"><CardTitle className="text-base">{provider.name}</CardTitle><CardDescription className="text-xs mt-1">{models.length} {provider.id === "ollama" ? "installed models" : "catalogued models"}</CardDescription></div>
                      </div>
                      <Badge variant="outline" className="text-[10px] w-fit">{providerStatusLabel(provider)}</Badge>
                      {provider.personalState === "configured" && <p className="text-[11px] text-muted-foreground">Personal key stored · not verified with provider</p>}
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-1 mb-3 max-h-48 overflow-y-auto">
                        {models.slice(0, 8).map(model => (
                          <div key={model.id} className="flex items-center gap-2 py-1.5 px-2 rounded-md hover:bg-accent/50 text-xs">
                            {provider.id === "ollama" ? <HardDrive className="h-3 w-3 shrink-0 text-muted-foreground" /> : <Cloud className="h-3 w-3 shrink-0 text-muted-foreground" />}
                            <span className="font-medium truncate flex-1">{model.name}</span>
                            {model.context !== undefined && <span className="text-muted-foreground">{Math.round(model.context / 1000)}K context</span>}
                          </div>
                        ))}
                        {models.length > 8 && <p className="text-[10px] text-muted-foreground text-center">+{models.length - 8} more catalogued models</p>}
                      </div>
                      {user && <ProviderCredentialControls ownerId={user.id} provider={provider} editing={editingProvider === provider.id}
                        onEdit={editing => setEditingProvider(editing ? provider.id : null)} refresh={refresh} disabled={loading} />}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          </TabsContent>
          <TabsContent value="local">
            <Card>
              <CardHeader><CardTitle className="text-base">Local Models</CardTitle><CardDescription>Only installed Ollama models are listed; no cloud key is needed.</CardDescription></CardHeader>
              <CardContent className="space-y-4">
                {localModels.length === 0 && <p className="text-sm text-muted-foreground">No installed local models were reported.</p>}
                {localModels.map(model => <div key={model.id} className="flex items-center justify-between py-2.5 px-3 rounded-lg hover:bg-accent/30">
                  <div><p className="text-sm font-medium">{model.name}</p><p className="text-[11px] text-muted-foreground">{(model.size / 1024 ** 3).toFixed(2)} GiB · {model.parameterSize} · {model.quantization}</p></div>
                  <div className="flex items-center gap-2"><Badge variant="secondary" className="text-[10px]">Installed</Badge>
                    <Button type="button" size="icon" variant="ghost" aria-label={`Delete ${model.name}`} disabled={loading || deleting !== null} onClick={() => void handleDelete(model.name)} className="h-7 w-7">
                      {deleting === model.name ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                    </Button>
                  </div>
                </div>)}
                <form onSubmit={handlePull} className="flex items-end gap-2 border-t border-border pt-4">
                  <div className="flex-1 space-y-1"><label htmlFor="pull-model" className="text-xs">Pull an Ollama model by name</label><Input id="pull-model" value={pullName} onChange={event => setPullName(event.target.value)} maxLength={256} placeholder="llama3.2" disabled={pulling || loading || !data} /></div>
                  <Button type="submit" variant="outline" size="sm" disabled={pulling || loading || !data || !pullName.trim()} className="gap-1">
                    {pulling ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />} {pulling ? "Pulling..." : "Pull"}
                  </Button>
                </form>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="search">
            <Card><CardHeader><CardTitle className="text-base">Search Installed Models</CardTitle><CardDescription>Filters the installed Ollama models, not a remote model library.</CardDescription></CardHeader>
              <CardContent className="space-y-4"><div className="relative"><Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" /><Input aria-label="Search installed models" value={searchQuery} onChange={event => setSearchQuery(event.target.value)} className="pl-9" /></div>
                {results.map(model => <p key={model.id} className="text-sm py-2">{model.name}</p>)}
                {results.length === 0 && <p className="text-sm text-muted-foreground">No matching installed models.</p>}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
