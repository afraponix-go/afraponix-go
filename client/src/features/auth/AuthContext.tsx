import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { getToken, setToken, clearToken, tokenAgeSeconds } from '../../lib/token'
import { queryClient } from '../../lib/queryClient'
import { fetchCurrentUser, refreshSession, type User } from './api'

// Anything user-scoped that lives outside React Query and must not leak between
// accounts in the same browser tab.
const ACTIVE_SYSTEM_KEY = 'afraponix_active_system'

// Drop every trace of the previous identity: cached query data and the persisted
// active-system selection. Without this, signing into a second account in the
// same tab shows the first account's cached systems and readings.
function resetClientState() {
  queryClient.clear()
  localStorage.removeItem(ACTIVE_SYSTEM_KEY)
}

type AuthState = {
  user: User | null
  status: 'loading' | 'authenticated' | 'anonymous'
  signIn: (token: string, user?: User) => Promise<void>
  signOut: () => void
  setUser: (user: User) => void
}

const AuthCtx = createContext<AuthState | null>(null)

// Sign-ins last 30 days; renew any token older than a day so people who use the
// app keep a rolling session and are never logged out mid-week.
const RENEW_AFTER_S = 24 * 60 * 60
let renewing: Promise<void> | null = null
function renewIfStale(): Promise<void> {
  const age = tokenAgeSeconds()
  if (age == null || age < RENEW_AFTER_S) return Promise.resolve()
  if (!renewing) renewing = refreshSession().catch(() => {}).finally(() => { renewing = null })
  return renewing
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [status, setStatus] = useState<AuthState['status']>('loading')

  // On boot, if we have a token, confirm it's still valid by fetching the user.
  useEffect(() => {
    let active = true
    if (!getToken()) {
      setStatus('anonymous')
      return
    }
    fetchCurrentUser()
      .then((u) => {
        if (!active) return
        setUser(u)
        setStatus('authenticated')
        void renewIfStale()
      })
      .catch(() => {
        if (!active) return
        clearToken()
        setStatus('anonymous')
      })
    return () => {
      active = false
    }
  }, [])

  // Also renew when the app/tab comes back into view (phones keep tabs alive for weeks).
  useEffect(() => {
    if (status !== 'authenticated') return
    const onVisible = () => { if (document.visibilityState === 'visible') void renewIfStale() }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [status])

  async function signIn(token: string, u?: User) {
    // Start clean so a new identity can't inherit the previous one's cache or
    // active-system selection.
    resetClientState()
    setToken(token)
    // The login/register/verify payloads are a trimmed user (no terms
    // acceptance, no verified flag), so always resolve the canonical record
    // from /auth/user — otherwise the terms gate would re-trigger on every
    // login for someone who already accepted. Fall back to the payload user
    // only if that fetch fails.
    let resolved = u
    try {
      resolved = await fetchCurrentUser()
    } catch {
      if (!resolved) throw new Error('Could not load your account. Please try again.')
    }
    setUser(resolved)
    setStatus('authenticated')
  }

  function signOut() {
    clearToken()
    resetClientState()
    setUser(null)
    setStatus('anonymous')
  }

  return <AuthCtx.Provider value={{ user, status, signIn, signOut, setUser }}>{children}</AuthCtx.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthCtx)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
