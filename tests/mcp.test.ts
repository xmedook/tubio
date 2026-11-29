import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { loginAgent, makeApp, seedUser, setPlan, type TestApp } from './helpers.ts'

afterEach(() => { delete process.env.TUBIO_MCP_OPEN })

const b64u = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const REDIR = 'https://claude.ai/api/mcp/auth_callback'

async function setup(plan = 'business') {
  process.env.TUBIO_MCP_OPEN = '1'
  const t = await makeApp()
  const u = await seedUser(t)
  setPlan(t, u.id, plan)
  const agent = await loginAgent(t)
  return { t, u, agent }
}
async function register(t: TestApp, redirect = REDIR) {
  const r = await t.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } })
  return { res: r, id: r.json().client_id as string }
}
/** Flujo completo: registra, aprueba en la pantalla de consentimiento y cambia el código por tokens. */
async function connect(s: Awaited<ReturnType<typeof setup>>, scope = 'read write') {
  const { id } = await register(s.t)
  const verifier = b64u(randomBytes(32))
  const challenge = b64u(createHash('sha256').update(verifier).digest())
  const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIR, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', scope })
  const page = await s.agent.get(`/oauth/authorize?${q}`)
  expect(page.statusCode).toBe(200)
  expect(page.body).toContain('Permitir')
  const ok = await s.agent.post('/oauth/authorize', { client_id: id, redirect_uri: REDIR, state: 'xyz', code_challenge: challenge, scope, decision: 'approve' })
  expect(ok.statusCode).toBe(303)
  const loc = new URL(ok.headers.location as string)
  expect(`${loc.origin}${loc.pathname}`).toBe(REDIR)
  expect(loc.searchParams.get('state')).toBe('xyz')
  const code = loc.searchParams.get('code') as string
  const tok = (body: Record<string, string>) => s.t.app.inject({ method: 'POST', url: '/oauth/token', payload: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  return { id, verifier, challenge, code, tok, ok }
}
const rpc = (t: TestApp, token: string | null, body: unknown) =>
  t.app.inject({ method: 'POST', url: '/mcp', payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } })
const call = async (t: TestApp, token: string, name: string, args: unknown = {}) =>
  (await rpc(t, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json().result

describe('MCP + OAuth', () => {
  it('cerrado por bandera: todo da 404', async () => {
    const t = await makeApp()
    for (const [m, u] of [['GET', '/.well-known/oauth-authorization-server'], ['GET', '/.well-known/oauth-protected-resource'], ['POST', '/mcp'], ['POST', '/oauth/register'], ['POST', '/oauth/token']] as const) {
      expect([403, 404]).toContain((await t.app.inject({ method: m, url: u, payload: m === 'POST' ? {} : undefined })).statusCode) // 403 = el 404 de un POST pasa antes por CSRF
    }
  })

  it('metadatos y 401 con WWW-Authenticate', async () => {
    const { t } = await setup()
    const as = (await t.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json()
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    expect(as.registration_endpoint).toMatch(/\/oauth\/register$/)
    const pr = (await t.app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' })).json()
    expect(pr.resource).toMatch(/\/mcp$/)
    const r = await rpc(t, null, { jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(r.statusCode).toBe(401)
    expect(r.headers['www-authenticate']).toContain('resource_metadata=')
    expect((await rpc(t, 'tbo_abcdefgh_' + 'x'.repeat(40), { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401)
  })

  it('registro: rechaza URIs peligrosas y clientes confidenciales', async () => {
    const { t } = await setup()
    for (const u of ['javascript:alert(1)', 'http://evil.com/cb', 'https://x.com/cb#frag', 'data:text/html,hi', 'https://u:p@x.com/cb', 'not a url']) {
      expect((await register(t, u)).res.statusCode).toBe(400)
    }
    expect((await register(t, 'http://localhost:6274/oauth/callback')).res.statusCode).toBe(201)
    expect((await register(t, 'cursor://anysphere.cursor-mcp/oauth/callback')).res.statusCode).toBe(201)
    const r = await t.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIR], token_endpoint_auth_method: 'client_secret_basic' } })
    expect(r.statusCode).toBe(400)
  })

  it('flujo completo: consentimiento, PKCE, tokens y herramientas', async () => {
    const s = await setup()
    const c = await connect(s)
    expect(c.ok.headers['content-security-policy']).toContain("form-action 'self' https://claude.ai")
    // verificador equivocado y redirect distinta fallan
    expect((await c.tok({ grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: b64u(randomBytes(32)) })).statusCode).toBe(400)
    const good = await c.tok({ grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: c.verifier })
    expect(good.statusCode).toBe(200)
    expect(good.headers['cache-control']).toBe('no-store')
    const tk = good.json()
    expect(tk.access_token).toMatch(/^tbo_/)
    expect(tk.refresh_token).toMatch(/^tbr_/)

    const init = (await rpc(s.t, tk.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json()
    expect(init.result.protocolVersion).toBe('2025-06-18')
    expect(init.result.serverInfo.name).toBe('túbio')
    const list = (await rpc(s.t, tk.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools
    expect(list.map((x: { name: string }) => x.name)).toEqual(expect.arrayContaining(['create_link', 'list_links', 'delete_link', 'get_link_stats']))
    expect(list.find((x: { name: string }) => x.name === 'delete_link').annotations.destructiveHint).toBe(true)
    expect(list.find((x: { name: string }) => x.name === 'create_link').inputSchema.type).toBe('object')
    expect((await rpc(s.t, tk.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202)

    const created = await call(s.t, tk.access_token, 'create_link', { target_url: 'https://example.com/hola', alias: 'prueba-mcp', title: 'Hola' })
    expect(created.isError).toBe(false)
    expect(created.structuredContent.alias).toBe('prueba-mcp')
    const linkId = created.structuredContent.id as number
    expect((await call(s.t, tk.access_token, 'list_links')).structuredContent.total).toBe(1)
    expect((await call(s.t, tk.access_token, 'update_link', { id: linkId, title: 'Nuevo' })).structuredContent.title).toBe('Nuevo')
    expect((await call(s.t, tk.access_token, 'get_link_stats', { id: linkId })).isError).toBe(false)
    const bad = await call(s.t, tk.access_token, 'create_link', { target_url: 'javascript:alert(1)' })
    expect(bad.isError).toBe(true)
    expect((await call(s.t, tk.access_token, 'create_link', { redirect_code: 999 })).content[0].text).toContain('Argumentos inválidos')
    expect((await call(s.t, tk.access_token, 'bio_block_types')).structuredContent.items.length).toBeGreaterThan(5)
    expect((await call(s.t, tk.access_token, 'delete_link', { id: linkId })).isError).toBe(false)
    expect((await call(s.t, tk.access_token, 'get_link', { id: linkId })).isError).toBe(true)
    // el mismo token sirve en la API REST
    const me = await s.t.app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${tk.access_token}` } })
    expect(me.json().email).toBe('ana@example.com')
  })

  it('un código sólo se usa una vez; el reuso revoca lo emitido', async () => {
    const s = await setup()
    const c = await connect(s)
    const args = { grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: c.verifier }
    const first = (await c.tok(args)).json()
    expect((await c.tok(args)).statusCode).toBe(400)
    expect((await rpc(s.t, first.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401)
  })

  it('refresh rota; reusar el viejo tumba la familia', async () => {
    const s = await setup()
    const c = await connect(s)
    const t1 = (await c.tok({ grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: c.verifier })).json()
    const r1 = await c.tok({ grant_type: 'refresh_token', client_id: c.id, refresh_token: t1.refresh_token })
    expect(r1.statusCode).toBe(200)
    const t2 = r1.json()
    expect(t2.access_token).not.toBe(t1.access_token)
    expect((await rpc(s.t, t1.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401) // el acceso anterior ya no vale
    expect((await rpc(s.t, t2.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(200)
    expect((await c.tok({ grant_type: 'refresh_token', client_id: c.id, refresh_token: t1.refresh_token })).statusCode).toBe(400) // reuso
    expect((await rpc(s.t, t2.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401) // cayó la familia
  })

  it('sólo lectura: las herramientas de escritura se niegan, también por REST', async () => {
    const s = await setup()
    const c = await connect(s, 'read')
    const tk = (await c.tok({ grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: c.verifier })).json()
    expect(tk.scope).toBe('read')
    expect((await call(s.t, tk.access_token, 'list_links')).isError).toBe(false)
    const w = await call(s.t, tk.access_token, 'create_link', { target_url: 'https://example.com' })
    expect(w.isError).toBe(true)
    expect(w.content[0].text).toContain('lectura')
    const rest = await s.t.app.inject({ method: 'POST', url: '/api/v1/links', payload: { target_url: 'https://example.com' }, headers: { authorization: `Bearer ${tk.access_token}`, 'content-type': 'application/json' } })
    expect(rest.statusCode).toBe(403)
  })

  it('plan gratis: no hay consentimiento ni MCP', async () => {
    const s = await setup('free')
    const { id } = await register(s.t)
    const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIR, code_challenge: b64u(randomBytes(32)), code_challenge_method: 'S256' })
    expect((await s.agent.get(`/oauth/authorize?${q}`)).statusCode).toBe(402)
  })

  it('authorize: redirect no registrada o sin PKCE nunca redirige al atacante', async () => {
    const s = await setup()
    const { id } = await register(s.t)
    const ch = b64u(randomBytes(32))
    const evil = await s.agent.get(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: 'https://evil.com/cb', code_challenge: ch, code_challenge_method: 'S256' })}`)
    expect(evil.statusCode).toBe(400)
    expect(evil.headers.location).toBeUndefined()
    const noPkce = await s.agent.get(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIR, code_challenge: ch, code_challenge_method: 'plain' })}`)
    expect(noPkce.statusCode).toBe(303)
    expect(String(noPkce.headers.location)).toContain('error=invalid_request')
    const deny = await s.agent.post('/oauth/authorize', { client_id: id, redirect_uri: REDIR, state: 's', code_challenge: ch, scope: 'read', decision: 'deny' })
    expect(String(deny.headers.location)).toContain('error=access_denied')
  })

  it('sin sesión, authorize manda a login; el POST exige CSRF', async () => {
    process.env.TUBIO_MCP_OPEN = '1'
    const t = await makeApp()
    const { id } = await register(t)
    const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: REDIR, code_challenge: b64u(randomBytes(32)), code_challenge_method: 'S256' })
    const r = await t.app.inject({ method: 'GET', url: `/oauth/authorize?${q}` })
    expect(r.statusCode).toBe(303)
    expect(String(r.headers.location)).toContain('/login?next=')
    expect((await t.app.inject({ method: 'POST', url: '/oauth/authorize', payload: 'decision=approve', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode).toBe(403)
  })

  it('revocar (RFC 7009) y desconectar desde el panel', async () => {
    const s = await setup()
    const c = await connect(s)
    const tk = (await c.tok({ grant_type: 'authorization_code', client_id: c.id, code: c.code, redirect_uri: REDIR, code_verifier: c.verifier })).json()
    expect((await s.agent.get('/panel/api')).body).toContain('Claude')
    const rv = await s.t.app.inject({ method: 'POST', url: '/oauth/revoke', payload: new URLSearchParams({ token: tk.refresh_token }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect(rv.statusCode).toBe(200)
    expect((await rpc(s.t, tk.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401)

    const c2 = await connect(s)
    const tk2 = (await c2.tok({ grant_type: 'authorization_code', client_id: c2.id, code: c2.code, redirect_uri: REDIR, code_verifier: c2.verifier })).json()
    const row = s.t.deps.db.prepare("SELECT MIN(id) FROM oauth_tokens WHERE revoked_at IS NULL").pluck().get() as number
    await s.agent.get('/panel/api')
    expect((await s.agent.post(`/panel/api/apps/${row}/revoke`)).statusCode).toBe(303)
    expect((await rpc(s.t, tk2.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401)
  })

  it('Origin: navegadores ajenos se rechazan; claude.ai pasa; las llaves tb_ siguen valiendo', async () => {
    const s = await setup()
    const key = 'tb_abcdefgh_' + 'k'.repeat(40)
    s.t.deps.db.prepare('INSERT INTO api_keys (user_id, name, prefix, key_hash, created_at) VALUES (?,?,?,?,?)').run(s.u.id, 'x', 'abcdefgh', createHash('sha256').update('k'.repeat(40)).digest('hex'), 1)
    const send = (origin?: string) => s.t.app.inject({ method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(origin ? { origin } : {}) } })
    expect((await send()).statusCode).toBe(200)
    expect((await send('https://claude.ai')).headers['access-control-allow-origin']).toBe('https://claude.ai')
    expect((await send('https://evil.example')).statusCode).toBe(403)
    expect((await s.t.app.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(405)
  })
})
