import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { planOf } from '../src/modules/plans/limits.ts'
import { setSetting } from '../src/modules/settings/repo.ts'
import { findUserByEmail } from '../src/modules/users/repo.ts'
import { Agent, makeApp, type TestApp } from './helpers.ts'

const DAY = 86400_000

async function registerAndVerify(t: TestApp, email: string, url = '/register', extra: Record<string, string> = {}) {
  const a = new Agent(t.app)
  const page = await a.get(url)
  const res = await a.post('/register', { name: 'Atleta', email, accept: '1', ...extra })
  if (res.statusCode !== 303) return { a, page, res, user: null }
  const link = /\/verify\/[\w-]+/.exec(t.mailer.sent.at(-1)!.text)![0]
  const v = await a.get(link)
  return { a, page, res, v, user: findUserByEmail(t.deps.db, email)! }
}

describe('código de alta (alianza INTURSPORT)', () => {
  it('existe por migración: Pro, 90 días, usos ilimitados', async () => {
    const t = await makeApp()
    const c = t.deps.db.prepare('SELECT r.days, r.max_uses, p.slug FROM redeem_codes r JOIN plans p ON p.id = r.plan_id WHERE r.code = ?').get('INTURSPORT')
    expect(c).toEqual({ days: 90, max_uses: null, slug: 'pro' })
  })

  it('?codigo= precarga el campo y avisa; al confirmar el correo da Pro 3 meses en lugar de la prueba, marcada', async () => {
    const t = await makeApp()
    setSetting(t.deps.db, 'founders_open', false)
    const { page, res, v, user, a } = await registerAndVerify(t, 'atleta@example.com', '/register?codigo=intursport', { codigo: 'intursport' })
    expect(page.body).toContain('value="INTURSPORT"')
    expect(page.body).toContain('Código INTURSPORT: Pro gratis por 90 días')
    expect(res.statusCode).toBe(303)
    expect(v!.statusCode).toBe(303)
    expect(user!.signup_code).toBe('INTURSPORT')
    expect(planOf(t.deps.db, user!, t.clock.now).slug).toBe('pro')
    expect(user!.plan_expires_at).toBe(t.clock.now + 90 * DAY)
    expect(user!.trial_used_at).toBe(t.clock.now) // reemplaza la prueba: ya no puede encadenar los 14 días
    expect(user!.founder_no).toBeNull()
    expect(t.deps.db.prepare("SELECT COUNT(*) FROM redemptions WHERE code = 'INTURSPORT'").pluck().get()).toBe(1)
    expect(t.deps.db.prepare("SELECT used FROM redeem_codes WHERE code = 'INTURSPORT'").pluck().get()).toBe(1)
    // sin botón de prueba y el POST de prueba no hace nada
    const plan = await a.get('/panel/checkout?plan=pro&period=month')
    expect(plan.body).not.toContain('/panel/trial?plan=pro')
    await a.post('/panel/trial?plan=business')
    expect(findUserByEmail(t.deps.db, 'atleta@example.com')!.plan_expires_at).toBe(t.clock.now + 90 * DAY)
    // al vencer se comporta como el fin de una prueba: vuelve a Gratis
    t.clock.now += 90 * DAY + 1
    expect(planOf(t.deps.db, findUserByEmail(t.deps.db, 'atleta@example.com')!, t.clock.now).slug).toBe('free')
  })

  it('sin código: igual que antes (Gratis y prueba de 14 días disponible)', async () => {
    const t = await makeApp()
    setSetting(t.deps.db, 'founders_open', false)
    const { user, a } = await registerAndVerify(t, 'normal@example.com')
    expect(user!.signup_code).toBeNull()
    expect(planOf(t.deps.db, user!, t.clock.now).slug).toBe('free')
    expect((await a.get('/panel/checkout?plan=pro&period=month')).body).toContain('/panel/trial?plan=pro')
    await a.post('/panel/trial?plan=pro')
    const u = findUserByEmail(t.deps.db, 'normal@example.com')!
    expect(planOf(t.deps.db, u, t.clock.now).slug).toBe('pro')
    expect(u.plan_expires_at).toBe(t.clock.now + 14 * DAY)
  })

  it('escrito a mano en el formulario, con minúsculas y espacios', async () => {
    const t = await makeApp()
    setSetting(t.deps.db, 'founders_open', false)
    const { user } = await registerAndVerify(t, 'mano@example.com', '/register', { codigo: '  InturSport ' })
    expect(user!.signup_code).toBe('INTURSPORT')
    expect(planOf(t.deps.db, user!, t.clock.now).slug).toBe('pro')
  })

  it('no se acumula con Fundadores', async () => {
    const t = await makeApp() // fundadores abiertos (default)
    const { user } = await registerAndVerify(t, 'fund@example.com', '/register?codigo=INTURSPORT', { codigo: 'INTURSPORT' })
    expect(user!.founder_no).toBeNull()
    expect(planOf(t.deps.db, user!, t.clock.now).slug).toBe('pro')
    // sin código sigue siendo fundador como antes
    const { user: otro } = await registerAndVerify(t, 'otro@example.com')
    expect(otro!.founder_no).toBe(1)
  })

  it('código que no existe o vencido: error en el campo y no crea la cuenta', async () => {
    const t = await makeApp()
    const g = await new Agent(t.app).get('/register?codigo=NOEXISTE')
    expect(g.body).toContain('Ese código no existe.')
    const { res } = await registerAndVerify(t, 'malo@example.com', '/register', { codigo: 'NOEXISTE' })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('Ese código no existe.')
    expect(findUserByEmail(t.deps.db, 'malo@example.com')).toBeUndefined()
    t.deps.db.prepare("UPDATE redeem_codes SET expires_at = ? WHERE code = 'INTURSPORT'").run(t.clock.now - 1)
    const { res: r2 } = await registerAndVerify(t, 'tarde@example.com', '/register', { codigo: 'INTURSPORT' })
    expect(r2.statusCode).toBe(422)
    expect(r2.body).toContain('Ese código ya venció.')
  })

  it('alta con Google después de llegar con ?codigo=', async () => {
    const CLIENT = 'cliente-123.apps.googleusercontent.com'
    let nonce = ''
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const fakeFetch = (async () => new Response(JSON.stringify({
      id_token: `${b({ alg: 'RS256' })}.${b({ iss: 'https://accounts.google.com', aud: CLIENT, exp: Math.floor(Date.UTC(2026, 9, 23) / 1000), sub: 'g-9', email: 'g@gmail.com', email_verified: true, name: 'G', nonce })}.firma`,
    }), { status: 200 })) as typeof fetch
    const t = await makeApp({ config: loadConfig({ env: 'test', dbPath: ':memory:', baseUrl: 'http://tubio.test', dataDir: '/tmp/tubio-test', googleClientId: CLIENT, googleClientSecret: 's3cr3t' }), fetch: fakeFetch })
    const a = new Agent(t.app)
    await a.get('/register?codigo=Intursport')
    const start = await a.get('/login/google')
    const loc = new URL(String(start.headers.location))
    nonce = loc.searchParams.get('nonce')!
    await a.get(`/login/google/callback?code=abc&state=${loc.searchParams.get('state')}`)
    const u = findUserByEmail(t.deps.db, 'g@gmail.com')!
    expect(u.signup_code).toBe('INTURSPORT')
    expect(u.founder_no).toBeNull()
    expect(planOf(t.deps.db, u, t.clock.now).slug).toBe('pro')
    expect(u.trial_used_at).toBe(t.clock.now)
  })
})
