import { describe, expect, it } from 'vitest'
import { Agent, loginAgent, makeApp, seedUser } from './helpers.ts'

describe('tema claro/oscuro', () => {
  it('guarda la elección en una cookie y marca el html', async () => {
    const t = await makeApp()
    await seedUser(t)
    const a: Agent = await loginAgent(t)
    expect((await a.get('/panel')).body).not.toContain('data-theme=')
    const r = await a.get('/tema/light?next=/panel')
    expect(r.statusCode).toBe(303)
    expect(r.headers.location).toBe('/panel')
    expect((await a.get('/panel')).body).toContain('<html lang="es-MX" data-theme="light">')
    await a.get('/tema/dark?next=/panel')
    expect((await a.get('/panel')).body).toContain('data-theme="dark"')
    await a.get('/tema/auto?next=/panel')
    expect((await a.get('/panel')).body).not.toContain('data-theme=')
  })
  it('rechaza next externo', async () => {
    const t = await makeApp()
    const r = await t.app.inject({ method: 'GET', url: '/tema/dark?next=https://evil.example' })
    expect(r.headers.location).toBe('/panel')
  })
})
