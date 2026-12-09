import type { Role, SessionUser } from './types'

const KEY = 'kwestnfc.session'

export function loginAs(role: Role, name: string): SessionUser {
  const user: SessionUser = {
    uid: `${Date.now()}-${Math.floor(Math.random() * 1e6).toString(36)}`,
    name,
    role,
    token: Math.random().toString(36).slice(2) + Date.now().toString(36),
    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
  }
  if (typeof window !== 'undefined') {
    localStorage.setItem(KEY, JSON.stringify(user))
  }
  return user
}

export function logout(): void {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(KEY)
  }
}

export function currentUser(): SessionUser | null {
  if (typeof window === 'undefined') return null
  const raw = localStorage.getItem(KEY)
  if (!raw) return null
  try {
    const u = JSON.parse(raw) as SessionUser
    if (u.expiresAt < Date.now()) {
      logout()
      return null
    }
    return u
  } catch {
    return null
  }
}

const ROLE_PERMISSIONS: Record<Role, string[]> = {
  admin: ['card:issue', 'card:debit', 'card:credit', 'card:block', 'card:unblock', 'user:manage', 'system:config', 'report:view'],
  vendor: ['card:debit', 'card:view', 'reader:view'],
  user: ['card:view', 'balance:check', 'card:freeze', 'reader:view'],
}

export function hasPermission(role: Role | undefined, permission: string): boolean {
  if (!role) return false
  return (ROLE_PERMISSIONS[role] ?? []).includes(permission)
}

export const isAdmin = (u: SessionUser | null) => !!u && u.role === 'admin'
export const isVendor = (u: SessionUser | null) => !!u && u.role === 'vendor'
export const isUser = (u: SessionUser | null) => !!u && u.role === 'user'
export const can = (u: SessionUser | null, perm: string) => hasPermission(u?.role, perm)
