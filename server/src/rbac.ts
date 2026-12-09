/* ==========================================================================
   Simple RBAC for the kwestNFC backend (server side, authoritative).
   ========================================================================== */

export type Role = 'admin' | 'vendor' | 'user' | 'driver' | 'student' | 'guest'

export interface User {
  uid: string
  name: string
  role: Role
  token: string
  expiresAt: number
}

export const ROLE_PERMISSIONS: Record<Role, string[]> = {
  admin: ['card:issue', 'card:debit', 'card:credit', 'card:block', 'card:unblock', 'user:manage', 'system:config', 'report:view'],
  vendor: ['card:debit', 'card:view', 'reader:view'],
  user: ['card:view', 'balance:check', 'card:freeze', 'reader:view'],
  // legacy aliases
  driver: ['card:debit', 'card:view', 'reader:view'],
  student: ['card:view', 'balance:check', 'card:freeze', 'reader:view'],
  guest: ['card:view', 'balance:check'],
}

export function hasPermission(role: Role | undefined, permission: string): boolean {
  if (!role) return false
  return (ROLE_PERMISSIONS[role] ?? []).includes(permission)
}

export function signToken(user: User, secret: string): string {
  // minimal HMAC JWT (HS256) using jsonwebtoken-compatible payload shape
  const header = { alg: 'HS256', typ: 'JWT' }
  const payload = { sub: user.uid, name: user.name, role: user.role, iat: Math.floor(Date.now() / 1000), exp: Math.floor(user.expiresAt / 1000) }
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b64(header)
  const pay = b64(payload)
  const crypto = require('crypto')
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${pay}`).digest('base64url')
  return `${head}.${pay}.${sig}`
}

export function verifyToken(token: string, secret: string): User | null {
  try {
    const crypto = require('crypto')
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url')
    const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[2]))
    if (!ok) return null
    if (payload.exp * 1000 < Date.now()) return null
    return {
      uid: payload.sub,
      name: payload.name,
      role: payload.role as Role,
      token,
      expiresAt: payload.exp * 1000,
    }
  } catch {
    return null
  }
}
