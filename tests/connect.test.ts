import { afterEach, describe, expect, it } from 'vitest'
import { loginAgent, makeApp, seedUser, setPlan } from './helpers.ts'
import { KEY_PLACEHOLDER, magicPrompt } from '../src/modules/api/connect.ts'

afterEach(() => { delete process.env.TUBIO_MCP_OPEN })

async function boot(plan = 'business') {
  const t = await makeApp()
  const u = await seedUser(t)
  setPlan(t, u.id, plan)
  t.deps.db.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').run(u.id)
  return { t, a: await loginAgent(t) }
}

describe('Conecta tu IA (prompt mágico)', () => {
  it('el inicio del panel enlaza a /panel/conectar, ya no al banner de Varita', async () => {
    const { a } = await boot()
    const home = await a.get('/panel')
    expect(home.body).toContain('href="/panel/conectar"')
    expect(home.body).toContain('Conecta tu IA')
    expect(home.body).not.toContain('Arma tu sitio con IA')
  })

  it('vista previa con marcador; al generar aparece la llave una sola vez y funciona', async () => {
    process.env.TUBIO_MCP_OPEN = '1'
    const { t, a } = await boot()
    const pre = await a.get('/panel/conectar')
    expect(pre.body).toContain(KEY_PLACEHOLDER.replace(/[<>]/g, ''))
    expect(pre.body).toContain('/mcp')
    for (const x of ['Un «conector» es', 'Agregar conector personalizado', 'Modo desarrollador', 'claude mcp add --transport http tubio', 'codex mcp add tubio --url', 'codex mcp login tubio', 'Free y Plus no los permiten', 'Cursor, VS Code']) expect(pre.body).toContain(x)
    expect(pre.body).not.toMatch(/tb_[a-z0-9]{8}_/)
    expect(t.deps.db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get()).toBe(0)

    expect((await a.post('/panel/conectar')).statusCode).toBe(303)
    const shown = await a.get('/panel/conectar')
    const key = /tb_[a-z0-9]{8}_[A-Za-z0-9_-]{32,64}/.exec(shown.body)?.[0] as string
    expect(key).toBeTruthy()
    expect(shown.body).not.toContain('TU_LLAVE_SE_PONE')
    expect(shown.body).toContain(`${t.deps.config.baseUrl}/api/v1`)
    expect(shown.body).toContain('Authorization: Bearer ' + key)
    expect(shown.headers['cache-control']).toBe('no-store')
    // la segunda vez ya no se ve
    expect((await a.get('/panel/conectar')).body).not.toContain(key)
    // la llave sirve y queda listada en Cuenta → API
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${key}` } })).json().email).toBe('ana@example.com')
    expect((await a.get('/panel/api')).body).toContain('Prompt mágico')
  })

  it('sin MCP abierto el prompt sólo trae la API; plan gratis ve el aviso y no puede generar', async () => {
    const { a } = await boot()
    const closed = (await a.get('/panel/conectar')).body
    expect(closed).not.toContain('/mcp')
    expect(closed).not.toContain('Agregar conector personalizado')
    const free = await boot('free')
    const page = await free.a.get('/panel/conectar')
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('Negocio')
    expect(page.body).not.toContain('Generar prompt')
    expect((await free.a.post('/panel/conectar')).statusCode).toBe(303)
    expect(free.t.deps.db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get()).toBe(0)
  })

  it('tope de 10 llaves', async () => {
    const { t, a } = await boot()
    for (let i = 0; i < 10; i++) t.deps.db.prepare('INSERT INTO api_keys (user_id, name, prefix, key_hash, created_at) VALUES (1, ?, ?, ?, 1)').run('k' + i, 'abcdefg' + i, 'h' + i)
    await a.get('/panel/conectar')
    await a.post('/panel/conectar')
    expect(t.deps.db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get()).toBe(10)
  })

  it('el prompt existe en español e inglés y nunca pide mostrar la llave', () => {
    const es = magicPrompt('es-MX', { base: 'https://x.test', key: 'tb_k', mcp: true })
    const en = magicPrompt('en', { base: 'https://x.test', key: 'tb_k', mcp: false })
    expect(es).toContain('https://x.test/mcp')
    expect(es).toContain('Nunca muestres ni repitas mi llave')
    expect(en).not.toContain('/mcp')
    expect(en).toContain('Never show or repeat my key')
    expect(en).toContain('Bearer tb_k')
  })
})
