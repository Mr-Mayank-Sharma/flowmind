"use client"

import { Suspense, useState, useCallback, useEffect } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import { Mail, Lock, User, Eye, EyeOff, ArrowRight, Sparkles, Loader2, Building2, Fingerprint } from "lucide-react"
import { startAuthentication } from "@simplewebauthn/browser"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent } from "@/components/ui/card"
import { useAuth } from "@/hooks/use-auth"
import { useToast } from "@/hooks/use-toast"
import { api, type MfaChallenge } from "@/lib/api"
import { internalAuthRedirect } from "@/lib/auth-redirect"
import { continueSamlRequest } from "@/lib/saml-navigation"

type Mode = "signin" | "signup"

interface FormData {
  name: string
  email: string
  password: string
}

interface FormErrors {
  name?: string
  email?: string
  password?: string
}

function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { login, completeMfa, completePasskey, register, isAuthenticated } = useAuth()
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null)
  const [factorCode, setFactorCode] = useState("")
  const toast = useToast()
  const [mode, setMode] = useState<Mode>("signin")

  const redirectTo = internalAuthRedirect(searchParams.get("redirect"))

  useEffect(() => {
    if (isAuthenticated) router.replace(redirectTo)
  }, [isAuthenticated, router, redirectTo])

  const [form, setForm] = useState<FormData>({ name: "", email: "", password: "" })
  const [errors, setErrors] = useState<FormErrors>({})
  const [showPassword, setShowPassword] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [ssoLoading, setSsoLoading] = useState<string | null>(null)
  const [ssoProviders, setSsoProviders] = useState<{ id: string; name: string }[]>([])
  const [generalError, setGeneralError] = useState<string | null>(null)
  const [organizationId, setOrganizationId] = useState("")

  const handleOrganizationSignIn = async (event: React.FormEvent) => {
    event.preventDefault()
    setSsoLoading("saml")
    setGeneralError(null)
    try {
      const request = await api.auth.samlLogin(organizationId.trim())
      continueSamlRequest(request, "login", redirectTo)
    } catch (error) {
      setGeneralError(error instanceof Error ? error.message : "Organization sign in failed")
      setSsoLoading(null)
    }
  }

  useEffect(() => {
    api.auth.ssoProviders().then(setSsoProviders).catch(() => {})
  }, [])

  const handleSso = async (provider: string) => {
    setSsoLoading(provider)
    setGeneralError(null)
    try {
      const { url } = await api.auth.ssoUrl(provider)
      const state = new URL(url).searchParams.get("state")
      if (state) sessionStorage.setItem(`flowmind-oauth-return:${state}`, redirectTo)
      window.location.href = url
    } catch (err) {
      setGeneralError(err instanceof Error ? err.message : "SSO is not configured")
      setSsoLoading(null)
    }
  }

  const handlePasskey = async () => {
    setSsoLoading("passkey")
    setGeneralError(null)
    try {
      const options = await api.auth.webauthnAuthOptions()
      const credential = await startAuthentication(options)
      const next = await completePasskey(credential)
      if (next) {
        setChallenge(next)
        return
      }
      toast.success("Signed in successfully")
    } catch (error) {
      setGeneralError(error instanceof Error ? error.message : "Passkey sign in failed")
    } finally {
      setSsoLoading(null)
    }
  }

  const handleChange = useCallback((field: keyof FormData) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm(prev => ({ ...prev, [field]: e.target.value }))
    setErrors(prev => ({ ...prev, [field]: undefined }))
    setGeneralError(null)
  }, [])

  const toggleMode = useCallback(() => {
    setMode(prev => (prev === "signin" ? "signup" : "signin"))
    setErrors({})
    setGeneralError(null)
    setForm({ name: "", email: "", password: "" })
  }, [])

  const validate = (): boolean => {
    const newErrors: FormErrors = {}
    if (!form.email.trim()) {
      newErrors.email = "Email is required"
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
      newErrors.email = "Invalid email address"
    }
    if (!form.password) {
      newErrors.password = "Password is required"
    } else if (mode === "signup" && form.password.length < 8) {
      newErrors.password = "Password must be at least 8 characters"
    }
    if (mode === "signup" && !form.name.trim()) {
      newErrors.name = "Name is required"
    }
    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!validate()) return

    setIsLoading(true)
    setGeneralError(null)

    try {
      if (mode === "signin") {
        const next = await login(form.email, form.password)
        setForm((previous) => ({ ...previous, password: "" }))
        if (next) { setChallenge(next); setIsLoading(false); return }
        toast.success("Signed in successfully")
      } else {
        await register(form.email, form.password, form.name)
        toast.success("Account created successfully")
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Something went wrong. Please try again."
      setGeneralError(message)
      setIsLoading(false)
    }
  }

  const verifyFactor = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!challenge) return
    if (Date.parse(challenge.expiresAt) <= Date.now()) { setGeneralError("This challenge expired. Return to sign in and try again."); return }
    setIsLoading(true)
    setGeneralError(null)
    try {
      await completeMfa(challenge.challengeToken, factorCode.trim())
      setFactorCode("")
    } catch (error) {
      setGeneralError(error instanceof Error ? error.message : "Verification failed")
    } finally { setIsLoading(false) }
  }

  if (challenge) return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm border-primary/20 shadow-xl">
        <CardContent className="space-y-5 p-6">
          <Lock className="h-8 w-8 text-primary" />
          <h1 className="text-xl font-semibold">Verify your sign in</h1>
          <p className="text-sm text-muted-foreground">Enter a fresh six-digit authenticator code or an unused recovery code. This request expires in five minutes.</p>
          <form onSubmit={verifyFactor} className="space-y-4">
            <label htmlFor="factor-code" className="text-sm font-medium">Authenticator or recovery code</label>
            <Input id="factor-code" autoFocus autoComplete="one-time-code" maxLength={64} value={factorCode} onChange={(event) => setFactorCode(event.target.value)} disabled={isLoading} required />
            {generalError && <p role="alert" className="text-sm text-destructive">{generalError}</p>}
            <Button className="w-full" type="submit" disabled={isLoading || !factorCode.trim()}>{isLoading ? "Verifying…" : "Verify & Sign In"}</Button>
            <Button className="w-full" type="button" variant="outline" disabled={isLoading} onClick={() => { setChallenge(null); setFactorCode(""); setGeneralError(null) }}>Return to sign in</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background p-4">
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute -top-40 -right-40 h-80 w-80 rounded-full bg-primary/5 blur-3xl" />
        <div className="absolute -bottom-40 -left-40 h-80 w-80 rounded-full bg-primary/5 blur-3xl" />
      </div>

      <Card className="relative w-full max-w-sm border-border/50 bg-surface shadow-xl">
        <CardContent className="p-0">
          <div className="flex flex-col items-center pt-8 pb-6">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 mb-4">
              <Sparkles className="h-6 w-6 text-primary" />
            </div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">FlowMind</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {mode === "signin" ? "Welcome back" : "Create your account"}
            </p>
          </div>

          <div className="flex mx-6 mb-6 rounded-lg bg-muted p-1">
            <button
              type="button"
              onClick={() => mode !== "signin" && toggleMode()}
              className={cn(
                "flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all",
                mode === "signin"
                  ? "bg-surface text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => mode !== "signup" && toggleMode()}
              className={cn(
                "flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all",
                mode === "signup"
                  ? "bg-surface text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              Sign Up
            </button>
          </div>

          {generalError && (
            <div role="alert" className="mx-6 mb-4 rounded-md bg-destructive/10 border border-destructive/20 px-4 py-3 text-sm text-destructive">
              {generalError}
            </div>
          )}

          <form onSubmit={handleSubmit} className="px-6 pb-6 space-y-4">
            {mode === "signup" && (
              <div className="space-y-2">
                <label htmlFor="name" className="text-sm font-medium text-foreground">Name</label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="name"
                    type="text"
                    placeholder="Your name"
                    value={form.name}
                    onChange={handleChange("name")}
                    className={cn("pl-9", errors.name && "border-destructive")}
                    disabled={isLoading}
                  />
                </div>
                {errors.name && <p className="text-xs text-destructive">{errors.name}</p>}
              </div>
            )}

            <div className="space-y-2">
              <label htmlFor="email" className="text-sm font-medium text-foreground">Email</label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="email"
                  type="email"
                  placeholder="you@example.com"
                  value={form.email}
                  onChange={handleChange("email")}
                  className={cn("pl-9", errors.email && "border-destructive")}
                  disabled={isLoading}
                />
              </div>
              {errors.email && <p className="text-xs text-destructive">{errors.email}</p>}
            </div>

            <div className="space-y-2">
              <label htmlFor="password" className="text-sm font-medium text-foreground">Password</label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  placeholder={mode === "signup" ? "At least 8 characters" : "Enter your password"}
                  value={form.password}
                  onChange={handleChange("password")}
                  className={cn("pl-9 pr-9", errors.password && "border-destructive")}
                  disabled={isLoading}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(prev => !prev)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              {errors.password && <p className="text-xs text-destructive">{errors.password}</p>}
              {mode === "signin" && (
                <div className="flex justify-end">
                  <Link
                    href="/forgot-password"
                    className="text-xs text-muted-foreground hover:text-primary transition-colors"
                  >
                    Forgot password?
                  </Link>
                </div>
              )}
            </div>

            <Button type="submit" className="w-full gap-2" disabled={isLoading}>
              {isLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowRight className="h-4 w-4" />
              )}
              {isLoading
                ? (mode === "signin" ? "Signing in..." : "Creating account...")
                : (mode === "signin" ? "Sign In" : "Create Account")}
            </Button>
          </form>

          {mode === "signin" && <Button type="button" variant="outline" className="mx-6 mb-6 w-[calc(100%-3rem)] gap-2" disabled={isLoading || ssoLoading !== null} onClick={() => void handlePasskey()}>
            {ssoLoading === "passkey" ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Fingerprint aria-hidden="true" className="h-4 w-4" />}
            {ssoLoading === "passkey" ? "Waiting for passkey…" : "Sign in with a passkey"}
          </Button>}

          <div className="px-6 pb-6">
            <div className="relative mb-4">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-border" />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-surface px-2 text-muted-foreground">Or continue with</span>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {ssoProviders.length === 0 ? (
                <div className="col-span-2 text-center text-xs text-muted-foreground">
                  No SSO providers configured
                </div>
              ) : (
                ssoProviders.map((p) => (
                  <Button
                    key={p.id}
                    variant="outline"
                    className="gap-2"
                    disabled={isLoading || ssoLoading !== null}
                    onClick={() => handleSso(p.id)}
                  >
                    {ssoLoading === p.id ? (
                      <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                    ) : (
                      <span aria-hidden="true" className="text-sm font-semibold">{p.name.charAt(0).toUpperCase()}</span>
                    )}
                    {p.name}
                  </Button>
                ))
              )}
            </div>
            <form onSubmit={handleOrganizationSignIn} className="mt-5 space-y-3 border-t border-border pt-5">
              <div className="space-y-2">
                <label htmlFor="organization-id" className="text-sm font-medium">Organization ID</label>
                <Input id="organization-id" autoComplete="off" maxLength={128} pattern={"[A-Za-z0-9_\\x2d]+"} value={organizationId} onChange={(event) => setOrganizationId(event.target.value)} disabled={isLoading || ssoLoading !== null} required />
                <p className="text-xs text-muted-foreground">Use the ID shared by your organization owner for SAML sign in.</p>
              </div>
              <Button className="w-full gap-2" type="submit" variant="outline" disabled={isLoading || ssoLoading !== null || !organizationId.trim()}>
                {ssoLoading === "saml" ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Building2 aria-hidden="true" className="h-4 w-4" />}
                Continue with organization
              </Button>
            </form>
          </div>

          <div className="border-t border-border px-6 py-4">
            <p className="text-center text-xs text-muted-foreground">
              {mode === "signin" ? "Don't have an account? " : "Already have an account? "}
              <button
                type="button"
                onClick={toggleMode}
                className="font-medium text-primary hover:underline"
              >
                {mode === "signin" ? "Sign up" : "Sign in"}
              </button>
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  )
}
