"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useAuth } from "@/hooks/use-auth"
import { api } from "@/lib/api"
import { AUTH_CHANGED_EVENT, getAccountSnapshot, type AccountSnapshot } from "@/lib/api/core"
import type { ProviderModelsData } from "@/lib/api/models"
import { isAccountSnapshotCurrent } from "@/lib/provider-models"

interface ProviderModelsState {
  snapshot: AccountSnapshot | null
  data: ProviderModelsData | null
  loading: boolean
  error: string | null
}

const EMPTY_STATE: ProviderModelsState = { snapshot: null, data: null, loading: false, error: null }

export function useProviderModels() {
  const { user } = useAuth()
  const ownerId = user?.id
  const [state, setState] = useState<ProviderModelsState>(EMPTY_STATE)
  const generation = useRef(0)
  const invalidate = useCallback(() => { generation.current++ }, [])

  const refresh = useCallback(async (): Promise<ProviderModelsData | null> => {
    const snapshot = getAccountSnapshot()
    const request = ++generation.current
    if (!ownerId || snapshot.accountId !== ownerId) {
      setState(EMPTY_STATE)
      return null
    }
    const isCurrent = () => generation.current === request && isAccountSnapshotCurrent(snapshot)
    setState(previous => ({ snapshot, data: previous.snapshot && isAccountSnapshotCurrent(previous.snapshot) ? previous.data : null, loading: true, error: null }))
    try {
      const [providers, localModels, registryModels, runtimeHealth] = await Promise.all([
        api.models.getProviders(), api.models.list(), api.models.listModels(), api.models.getRuntimeHealth(),
      ])
      if (!isCurrent()) return null
      const data = { providers, localModels, registryModels, runtimeHealth }
      setState({ snapshot, data, loading: false, error: null })
      return data
    } catch {
      if (isCurrent()) setState({ snapshot, data: null, loading: false, error: "Provider status unavailable. Refresh before configuring or selecting a model." })
      return null
    }
  }, [ownerId])

  useEffect(() => {
    const snapshot = getAccountSnapshot()
    void refresh()
    const clearChangedAccount = () => {
      if (isAccountSnapshotCurrent(snapshot)) return
      invalidate()
      setState(EMPTY_STATE)
    }
    window.addEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
    window.addEventListener("storage", clearChangedAccount)
    return () => {
      invalidate()
      window.removeEventListener(AUTH_CHANGED_EVENT, clearChangedAccount)
      window.removeEventListener("storage", clearChangedAccount)
    }
  }, [refresh, invalidate])

  const visible = !!state.snapshot && state.snapshot.accountId === ownerId && isAccountSnapshotCurrent(state.snapshot)
  return { data: visible ? state.data : null, loading: visible && state.loading, error: visible ? state.error : null, refresh }
}
