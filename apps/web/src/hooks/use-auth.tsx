"use client"

import { createContext, useContext, useState, useRef, useEffect, useCallback, type ReactNode } from "react"
import { api, getToken, AUTH_CHANGED_EVENT, setUserCookie, type User, type MfaChallenge, type SamlCallbackInput } from "@/lib/api"

interface AuthContextValue {
  user: User | null
  isLoading: boolean
  isAuthenticated: boolean
  login: (email: string, password: string) => Promise<MfaChallenge | undefined>
  completeMfa: (challengeToken: string, code: string) => Promise<void>
  completeSso: (input: { provider: string; purpose?: "login" | "link"; code?: string; state: string; error?: string }) => Promise<MfaChallenge | undefined>
  completeSaml: (input: SamlCallbackInput) => Promise<MfaChallenge | undefined>
  completePasskey: (credential: Parameters<typeof api.auth.verifyWebauthnLogin>[0]) => Promise<MfaChallenge | undefined>
  register: (email: string, password: string, name?: string) => Promise<void>
  logout: () => Promise<void>
  refreshUser: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const currentUser = useRef(user)
  currentUser.current = user

  const refreshUser = useCallback(async () => {
    try {
      const u = await api.auth.me()
      setUser(u)
      setUserCookie(u)
    } catch (err) {
      if ((err as { code?: string })?.code === "UNAUTHORIZED" && !getToken()) {
        setUser(null)
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const init = async () => {
      if (!cancelled) {
        try {
          const u = await api.auth.me()
          if (!cancelled) {
            setUser(u)
            setUserCookie(u)
          }
        } catch (err) {
          if (!cancelled && (err as { code?: string })?.code === "UNAUTHORIZED" && !getToken()) {
            setUser(null)
          }
        } finally {
          if (!cancelled) setIsLoading(false)
        }
      }
    }
    init()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const onAuthChange = () => {
      if (!localStorage.getItem("flowmind_user")) {
        setUser(null)
        if (currentUser.current) {
          currentUser.current = null
          window.location.replace("/login")
        }
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key !== "flowmind_user") return
      const identity = (value: string | null): unknown => {
        try { return value ? JSON.parse(value)?.id : null } catch { return null }
      }
      if (identity(event.oldValue) !== identity(event.newValue)) window.location.reload()
    }
    window.addEventListener(AUTH_CHANGED_EVENT, onAuthChange)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener(AUTH_CHANGED_EVENT, onAuthChange)
      window.removeEventListener("storage", onStorage)
    }
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.auth.login({ email, password })
    if ("mfaRequired" in res) return res
    setUser(res.user)
  }, [])

  const completeMfa = useCallback(async (challengeToken: string, code: string) => {
    const res = await api.auth.completeMfa({ challengeToken, code })
    setUser(res.user)
  }, [])

  const completeSso = useCallback(async (input: { provider: string; purpose?: "login" | "link"; code?: string; state: string; error?: string }) => {
    const res = await api.auth.ssoCallback(input)
    if ("mfaRequired" in res) return res
    setUser(res.user)
  }, [])

  const completeSaml = useCallback(async (input: SamlCallbackInput) => {
    const res = await api.auth.samlCallback(input)
    if ("mfaRequired" in res) return res
    setUser(res.user)
  }, [])

  const completePasskey = useCallback(async (credential: Parameters<typeof api.auth.verifyWebauthnLogin>[0]) => {
    const res = await api.auth.verifyWebauthnLogin(credential)
    if ("mfaRequired" in res) return res
    setUser(res.user)
  }, [])

  const register = useCallback(async (email: string, password: string, name?: string) => {
    const res = await api.auth.register({ email, password, name })
    setUser(res.user)
  }, [])

  const logout = useCallback(async () => {
    await api.auth.logout()
    setUser(null)
  }, [])

  return (
    <AuthContext.Provider value={{ user, isLoading, isAuthenticated: !!user, login, completeMfa, completeSso, completeSaml, completePasskey, register, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}
