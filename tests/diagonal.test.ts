import { describe, expect, it } from 'vitest'
import { makeApp } from './helpers.ts'

describe('diagonal final', () => {
  it('redirige /ruta/ a /ruta conservando la query, sin redirecciones abiertas', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const t = await makeApp()
    const get = (url: string) => t.app.inject({ method: 'GET', url })
    const r = await get('/web/?utm_source=meta')
    expect(r.statusCode).toBe(301)
    expect(r.headers.location).toBe('/web?utm_source=meta')
    expect((await get('/help/')).headers.location).toBe('/help')
    expect((await get('/')).statusCode).toBe(200)
    for (const bad of ['//evil.com/', '/\\evil.com/', '///evil.com/']) {
      const x = await get(bad)
      expect(String(x.headers.location ?? '')).not.toMatch(/^(\/\/|\/\\|https?:)/)
      expect(String(x.headers.location ?? '')).not.toContain('evil')
    }
    expect((await t.app.inject({ method: 'POST', url: '/help/' })).statusCode).not.toBe(301)
    delete process.env.TUBIO_WEB_OPEN
  })
})
