import type { AppDeps } from '../../app.ts'
import type { DB } from '../../db/index.ts'
import { findUserById, updateUser } from '../users/repo.ts'
import { getPlan, type Plan } from './limits.ts'
import { redeem } from './redeem.ts'

/** Cookie firmada con el código válido de ?codigo= (para el alta con Google, que sale del formulario) */
export const CODE_COOKIE = 'tb_codigo'

/** Código al registrarse (p. ej. INTURSPORT): mayúsculas y sin espacios, como el canje del panel */
export const normCode = (raw: string): string => raw.trim().toUpperCase().replace(/\s+/g, '').slice(0, 40)

export type SignupCode = { code: string; plan: Plan; days: number }

/**
 * ¿Sirve este código para darse de alta? Usa los códigos de canje (`redeem_codes`, se administran en /admin/redeem).
 * Devuelve el código o la clave del error del campo.
 */
export function checkSignupCode(db: DB, raw: string, now: number): { ok: SignupCode } | { error: string } {
  const code = normCode(raw)
  const c = db.prepare('SELECT code, plan_id, days, max_uses, used, expires_at FROM redeem_codes WHERE code = ?').get(code) as
    | { code: string; plan_id: number; days: number; max_uses: number | null; used: number; expires_at: number | null }
    | undefined
  const plan = c ? getPlan(db, c.plan_id) : undefined
  if (!c || !plan) return { error: 'redeem.invalid' }
  if (c.expires_at && c.expires_at < now) return { error: 'redeem.expired' }
  if (c.max_uses !== null && c.used >= c.max_uses) return { error: 'redeem.used_up' }
  return { ok: { code: c.code, plan, days: c.days } }
}

/**
 * Al confirmar el correo (o al entrar con Google): si la cuenta se dio de alta con código, lo canjea y ese tiempo
 * REEMPLAZA la prueba normal (trial_used_at queda puesto: al vencer se comporta igual que el fin de una prueba).
 * No se acumula con Fundadores: quien lo llama no reclama fundador si esto devuelve el canje.
 */
export function applySignupCode(deps: AppDeps, userId: number): { code: string; plan: string; until: number } | null {
  const { db } = deps
  const u = findUserById(db, userId)
  if (!u?.signup_code || !u.email_verified_at) return null
  if (db.prepare('SELECT 1 FROM redemptions WHERE code = ? AND user_id = ?').get(u.signup_code, userId)) return null
  if (redeem(deps, userId, u.signup_code)) return null
  const now = deps.now()
  if (!u.trial_used_at) updateUser(db, userId, { trial_used_at: now }, now)
  const after = findUserById(db, userId)!
  return { code: u.signup_code, plan: getPlan(db, after.plan_id!)?.name ?? '', until: after.plan_expires_at ?? now }
}
