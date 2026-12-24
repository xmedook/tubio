import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeApp, type TestApp } from './helpers.ts'

const DATA = '/tmp/tubio-test-privado'
const CODE = 'a1b2c3d4e5'
const dir = join(DATA, 'privado', CODE)
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'

describe('páginas privadas /_/r/<código>/', () => {
  let t: TestApp
  beforeAll(async () => {
    rmSync(DATA, { recursive: true, force: true })
    mkdirSync(join(dir, 'media'), { recursive: true })
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><title>Nombre Secreto</title><meta property="og:image" content="x.jpg"></head><body><img src="media/foto.jpg"><a href="{{REGALO}}">Abrir</a></body></html>')
    writeFileSync(join(dir, 'media', 'foto.jpg'), Buffer.alloc(2048, 1))
    const base = await makeApp()
    t = await makeApp({ config: { ...base.deps.config, dataDir: DATA } })
  })
  afterAll(() => rmSync(DATA, { recursive: true, force: true }))

  it('sirve la página con noindex, sin caché, sin referer y sin nombre en el título', async () => {
    const r = await t.app.inject({ url: `/_/r/${CODE}/`, headers: { 'user-agent': UA } })
    expect(r.statusCode).toBe(200)
    expect(r.headers['x-robots-tag']).toContain('noindex')
    expect(String(r.headers['cache-control'])).toContain('no-store')
    expect(r.headers['referrer-policy']).toBe('no-referrer')
    expect(r.body).toContain('<title>Para ti</title>')
    expect(r.body).not.toContain('Nombre Secreto')
    expect(r.body).not.toContain('og:image')
    expect(r.body).toContain('href="regalo" rel="nofollow noreferrer noopener"')
  })

  it('sin barra final redirige a la ruta con barra', async () => {
    const r = await t.app.inject({ url: `/_/r/${CODE}` })
    expect(r.statusCode).toBe(301)
    expect(r.headers.location).toBe(`/_/r/${CODE}/`)
  })

  it('a los lectores de vista previa les da una página neutra y no les da fotos', async () => {
    const ua = 'WhatsApp/2.24.1 A'
    const r = await t.app.inject({ url: `/_/r/${CODE}/`, headers: { 'user-agent': ua } })
    expect(r.body).not.toContain('media/')
    expect(r.body).toContain('Para ti')
    const m = await t.app.inject({ url: `/_/r/${CODE}/media/foto.jpg`, headers: { 'user-agent': 'facebookexternalhit/1.1' } })
    expect(m.statusCode).toBe(404)
  })

  it('sirve los archivos con Range y sin caché', async () => {
    const r = await t.app.inject({ url: `/_/r/${CODE}/media/foto.jpg`, headers: { 'user-agent': UA, range: 'bytes=0-9' } })
    expect(r.statusCode).toBe(206)
    expect(r.rawPayload.length).toBe(10)
    expect(String(r.headers['cache-control'])).toContain('no-store')
  })

  it('no lista carpetas ni deja salir de la carpeta', async () => {
    for (const u of [`/_/r/${CODE}/media/`, `/_/r/${CODE}/media`, `/_/r/${CODE}/media/..%2Findex.html`, `/_/r/${CODE}/media/x.html`, '/_/r/zzzzzzzzzz/', '/_/r/', '/_/r']) {
      const r = await t.app.inject({ url: u, headers: { 'user-agent': UA } })
      expect([404, 400], u).toContain(r.statusCode)
    }
  })

  it('el regalo sin liga muestra el aviso; con liga redirige', async () => {
    const a = await t.app.inject({ url: `/_/r/${CODE}/regalo`, headers: { 'user-agent': UA } })
    expect(a.statusCode).toBe(200)
    expect(a.body).toContain('Tu tarjeta estará lista muy pronto.')
    writeFileSync(join(dir, 'regalo.json'), JSON.stringify({ url: 'https://example.com/gc?x=1' }))
    const b = await t.app.inject({ url: `/_/r/${CODE}/regalo`, headers: { 'user-agent': UA } })
    expect(b.statusCode).toBe(302)
    expect(b.headers.location).toBe('https://example.com/gc?x=1')
    expect(b.headers['referrer-policy']).toBe('no-referrer')
    for (const h of [{ 'sec-purpose': 'prefetch' }, { 'sec-purpose': 'prefetch;prerender' }, { purpose: 'prefetch' }, { 'x-moz': 'prefetch' }]) {
      const pf = await t.app.inject({ url: `/_/r/${CODE}/regalo`, headers: { 'user-agent': UA, ...h } })
      expect(pf.statusCode).toBe(204)
      expect(pf.headers.location).toBeUndefined()
    }
    writeFileSync(join(dir, 'regalo.json'), JSON.stringify({ url: 'javascript:alert(1)' }))
    const c = await t.app.inject({ url: `/_/r/${CODE}/regalo`, headers: { 'user-agent': UA } })
    expect(c.statusCode).toBe(200)
  })

  it('modo tarjeta: conserva el título y permite su script y Google Fonts', async () => {
    const C2 = 'f6g7h8i9j0'
    const d2 = join(DATA, 'privado', C2)
    mkdirSync(d2, { recursive: true })
    writeFileSync(join(d2, 'index.html'), '<!doctype html><html><head><title>Felices fiestas</title><meta property="og:title" content="x"></head><body><script>1</script></body></html>')
    writeFileSync(join(d2, 'config.json'), '{"modo":"tarjeta"}')
    const r = await t.app.inject({ url: `/_/r/${C2}/`, headers: { 'user-agent': UA } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain('<title>Felices fiestas</title>')
    // el og: propio del HTML se quita; solo queda el que arma túbio desde config.json
    expect(r.body).not.toContain('og:title" content="x"')
    expect(r.headers['x-robots-tag']).toContain('noindex')
    const csp = String(r.headers['content-security-policy'])
    expect(csp).toContain("script-src 'unsafe-inline'")
    expect(csp).toContain('https://fonts.gstatic.com')
    expect(csp).toContain("connect-src 'none'")
    const sin = await t.app.inject({ url: `/_/r/${CODE}/`, headers: { 'user-agent': UA } })
    expect(String(sin.headers['content-security-policy'])).not.toContain('script-src')
  })

  it('modo tarjeta: los lectores de vista previa reciben título e imagen elegidos, y solo esa imagen', async () => {
    const C3 = 'k1l2m3n4o5'
    const d3 = join(DATA, 'privado', C3)
    mkdirSync(join(d3, 'media'), { recursive: true })
    writeFileSync(join(d3, 'index.html'), '<!doctype html><html><head><title>Fiestas</title></head><body>Contenido</body></html>')
    writeFileSync(join(d3, 'config.json'), '{"modo":"tarjeta","titulo":"Felices fiestas","descripcion":"Una tarjeta","imagen":"sobre.png"}')
    writeFileSync(join(d3, 'media', 'sobre.png'), Buffer.alloc(64, 1))
    writeFileSync(join(d3, 'media', 'otra.png'), Buffer.alloc(64, 1))
    const bot = { 'user-agent': 'WhatsApp/2.23.20 A' }
    const r = await t.app.inject({ url: `/_/r/${C3}/`, headers: bot })
    expect(r.body).toContain('og:image" content="https://tubio.link/_/r/k1l2m3n4o5/media/sobre.png"')
    expect(r.body).toContain('<title>Felices fiestas</title>')
    expect(r.body).not.toContain('Contenido')
    expect(r.headers['x-robots-tag']).toContain('noindex')
    expect((await t.app.inject({ url: `/_/r/${C3}/media/sobre.png`, headers: bot })).statusCode).toBe(200)
    expect((await t.app.inject({ url: `/_/r/${C3}/media/otra.png`, headers: bot })).statusCode).toBe(404)
    expect((await t.app.inject({ url: `/_/r/${CODE}/media/foto.jpg`, headers: bot })).statusCode).toBe(404)
    const humano = await t.app.inject({ url: `/_/r/${C3}/`, headers: { 'user-agent': UA } })
    expect(humano.body).toContain('Contenido')
    expect(humano.body).toContain('og:image" content="https://tubio.link/_/r/k1l2m3n4o5/media/sobre.png"')
    const neutral = await t.app.inject({ url: `/_/r/${CODE}/`, headers: bot })
    expect(neutral.body).not.toContain('og:image')
  })
})
