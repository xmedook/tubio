import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { PANEL_CSP, type AppDeps } from '../../app.ts'
import { randomToken, safeEqual, sha256 } from '../../lib/crypto.ts'
import { html } from '../../lib/html.ts'
import { panelLayout } from '../../views/layout.ts'
import { csrfField } from '../../views/ui.ts'
import { sendHtml, userGuard } from '../../web/context.ts'
import { field } from '../../web/forms.ts'
import { limitsOf } from '../plans/limits.ts'
import { audit } from '../settings/repo.ts'
import { findUserById, type User } from '../users/repo.ts'

/**
 * OAuth 2.1 para clientes MCP (Claude, ChatGPT, Cursor…): registro dinámico (RFC 7591), código + PKCE S256
 * (obligatorio), refresh con rotación y detección de reuso, revocación (RFC 7009) y metadatos (RFC 8414 / 9728).
 * El usuario aprueba con su sesión de túbio; no hay secretos que pegar. Todo cierra con TUBIO_MCP_OPEN != "1".
 */

export const mcpOpen = () => process.env.TUBIO_MCP_OPEN === '1'
export const SCOPES = ['read', 'write'] as const
export type Scope = (typeof SCOPES)[number]

const ACCESS_TTL = 60 * 60 * 1000
const REFRESH_TTL = 60 * 24 * 60 * 60 * 1000
const CODE_TTL = 10 * 60 * 1000
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const BAD_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:'])

/** URI de retorno aceptable: https, http sólo en loopback, o esquema propio de app (cursor:, vscode:…); sin fragmento. */
export function validRedirect(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 500 || /[\x00-\x20\x7f\\]/.test(u)) return false
  let p: URL
  try { p = new URL(u) } catch { return false }
  if (p.hash || BAD_SCHEMES.has(p.protocol)) return false
  if (p.protocol === 'https:') return !p.username && !p.password
  if (p.protocol === 'http:') return LOOPBACK.has(p.hostname) && !p.username && !p.password
  return /^[a-z][a-z0-9+.-]*:$/.test(p.protocol) && p.protocol.length >= 4 // app nativa: esquema propio
}

export function parseScope(s: unknown): Scope[] {
  const asked = typeof s === 'string' && s.trim() ? s.trim().split(/\s+/) : [...SCOPES]
  const ok = asked.filter((x): x is Scope => (SCOPES as readonly string[]).includes(x))
  return ok.length ? [...new Set(ok)] : [...SCOPES]
}

type TokenRow = { id: number; user_id: number; client_id: string; family: string; access_hash: string; access_expires: number; refresh_hash: string; refresh_expires: number; refresh_used_at: number | null; scope: string; revoked_at: number | null }

function mint(prefixKind: 'tbo' | 'tbr') {
  const prefix = randomToken(8).toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(8, 'x').slice(0, 8)
  const secret = randomToken(32)
  return { prefix, secret, token: `${prefixKind}_${prefix}_${secret}` }
}

function issue(deps: AppDeps, o: { userId: number; clientId: string; family: string; scope: string }) {
  const now = deps.now()
  let a = mint('tbo')
  while (deps.db.prepare('SELECT 1 FROM oauth_tokens WHERE access_prefix = ?').get(a.prefix)) a = mint('tbo')
  let r = mint('tbr')
  while (deps.db.prepare('SELECT 1 FROM oauth_tokens WHERE refresh_prefix = ?').get(r.prefix)) r = mint('tbr')
  deps.db.prepare('INSERT INTO oauth_tokens (user_id, client_id, family, access_prefix, access_hash, access_expires, refresh_prefix, refresh_hash, refresh_expires, scope, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(o.userId, o.clientId, o.family, a.prefix, sha256(a.secret), now + ACCESS_TTL, r.prefix, sha256(r.secret), now + REFRESH_TTL, o.scope, now)
  return { access_token: a.token, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: r.token, scope: o.scope }
}

export type Bearer = { user: User; scope: Scope[]; via: 'key' | 'oauth' }

/**
 * Credencial del encabezado Authorization: llave de API (tb_…, alcance completo) o token OAuth (tbo_…).
 * Devuelve 'unauthorized' o el usuario con su alcance; el plan lo revisa quien llama.
 */
export function resolveBearer(deps: AppDeps, header: unknown): Bearer | 'unauthorized' {
  const { db } = deps
  const raw = String(header ?? '').replace(/^Bearer\s+/i, '')
  const k = /^tb_([a-z0-9]{8})_([A-Za-z0-9_-]{32,64})$/.exec(raw)
  if (k) {
    const row = db.prepare('SELECT * FROM api_keys WHERE prefix = ?').get(k[1]) as { id: number; user_id: number; key_hash: string } | undefined
    if (!row || !safeEqual(sha256(k[2] as string), row.key_hash)) return 'unauthorized'
    const user = findUserById(db, row.user_id)
    if (!user || user.status !== 'active') return 'unauthorized'
    db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(deps.now(), row.id)
    return { user, scope: [...SCOPES], via: 'key' }
  }
  const o = /^tbo_([a-z0-9]{8})_([A-Za-z0-9_-]{32,64})$/.exec(raw)
  if (!o) return 'unauthorized'
  const row = db.prepare('SELECT * FROM oauth_tokens WHERE access_prefix = ?').get(o[1]) as TokenRow | undefined
  if (!row || row.revoked_at || row.access_expires <= deps.now() || !safeEqual(sha256(o[2] as string), row.access_hash)) return 'unauthorized'
  const user = findUserById(db, row.user_id)
  if (!user || user.status !== 'active') return 'unauthorized'
  db.prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE id = ?').run(deps.now(), row.id)
  return { user, scope: parseScope(row.scope), via: 'oauth' }
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const pkceOk = (verifier: string, challenge: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && safeEqual(b64url(createHash('sha256').update(verifier).digest()), challenge)

/** Orígenes que pueden llamar a /mcp y /oauth desde un navegador (los clientes de servidor no mandan Origin). */
export function originAllowed(origin: string, baseUrl: string): boolean {
  try {
    const o = new URL(origin)
    if (o.origin === new URL(baseUrl).origin) return true
    if (o.protocol === 'http:' && LOOPBACK.has(o.hostname)) return true
    if (o.protocol !== 'https:') return false
    const extra = (process.env.TUBIO_MCP_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return ['claude.ai', 'claude.com', 'anthropic.com', 'chatgpt.com', 'openai.com', 'perplexity.ai', ...extra].some((d) => o.hostname === d || o.hostname.endsWith('.' + d))
  } catch {
    return false
  }
}

export function cors(req: FastifyRequest, reply: FastifyReply, baseUrl: string): void {
  const origin = req.headers.origin
  if (origin && originAllowed(origin, baseUrl)) {
    reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin')
      .header('Access-Control-Allow-Headers', 'authorization, content-type, mcp-protocol-version, mcp-session-id')
      .header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS').header('Access-Control-Expose-Headers', 'WWW-Authenticate')
  }
}

const jerr = (reply: FastifyReply, status: number, error: string, description?: string) =>
  reply.code(status).header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send({ error, ...(description ? { error_description: description } : {}) })

export function registerOAuth(app: FastifyInstance, deps: AppDeps): void {
  const { db } = deps
  const base = deps.config.baseUrl
  const open = (reply: FastifyReply) => (mcpOpen() ? true : (reply.callNotFound(), false))
  const noCsrf = (max: number, window = '10 minutes') => ({ config: { csrf: false, rateLimit: { max, timeWindow: window } } })

  const protectedResource = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!open(reply)) return reply
    cors(req, reply, base)
    return { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: [...SCOPES], resource_name: 'túbio' }
  }
  app.get('/.well-known/oauth-protected-resource', noCsrf(120, '1 minute'), protectedResource)
  app.get('/.well-known/oauth-protected-resource/mcp', noCsrf(120, '1 minute'), protectedResource)

  app.get('/.well-known/oauth-authorization-server', noCsrf(120, '1 minute'), async (req, reply) => {
    if (!open(reply)) return reply
    cors(req, reply, base)
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...SCOPES],
    }
  })

  for (const p of ['/oauth/register', '/oauth/token', '/oauth/revoke']) {
    app.options(p, noCsrf(120, '1 minute'), async (req, reply) => { cors(req, reply, base); return reply.code(204).send() })
  }

  // ---------- registro dinámico de clientes (RFC 7591), clientes públicos ----------
  app.post('/oauth/register', noCsrf(20, '1 hour'), async (req, reply) => {
    if (!open(reply)) return reply
    cors(req, reply, base)
    const b = (req.body ?? {}) as Record<string, unknown>
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : []
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) return jerr(reply, 400, 'invalid_redirect_uri', 'redirect_uris: https, http en localhost o el esquema de tu app')
    if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== 'none') return jerr(reply, 400, 'invalid_client_metadata', 'sólo clientes públicos (token_endpoint_auth_method: none) con PKCE')
    if ((db.prepare('SELECT COUNT(*) FROM oauth_clients').pluck().get() as number) >= 5000) return jerr(reply, 503, 'temporarily_unavailable')
    const name = String(b.client_name ?? '').replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 80) || 'Aplicación MCP'
    const clientId = 'tbc_' + randomToken(18)
    db.prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?,?,?,?)').run(clientId, name, JSON.stringify(uris), deps.now())
    return reply.code(201).header('Cache-Control', 'no-store').send({
      client_id: clientId, client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPES.join(' '),
    })
  })

  // ---------- autorización ----------
  type AuthParams = { client_id: string; redirect_uri: string; state: string; code_challenge: string; scope: string }
  function readParams(src: Record<string, unknown>): { ok: true; p: AuthParams; clientName: string } | { ok: false; error: string } {
    const s = (k: string) => (typeof src[k] === 'string' ? (src[k] as string) : '')
    const client = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(s('client_id')) as { client_id: string; name: string; redirect_uris: string } | undefined
    if (!client) return { ok: false, error: 'client_id desconocido' }
    const uri = s('redirect_uri')
    if (!(JSON.parse(client.redirect_uris) as string[]).includes(uri)) return { ok: false, error: 'redirect_uri no registrada' }
    return { ok: true, clientName: client.name, p: { client_id: client.client_id, redirect_uri: uri, state: s('state').slice(0, 500), code_challenge: s('code_challenge'), scope: parseScope(s('scope')).join(' ') } }
  }
  const back = (reply: FastifyReply, uri: string, params: Record<string, string>) => {
    const u = new URL(uri)
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v)
    u.searchParams.set('iss', base)
    return reply.redirect(u.toString(), 303)
  }
  /** Chrome aplica form-action también a la redirección del POST: se permite sólo el destino ya validado. */
  const allowRedirectTarget = (req: FastifyRequest, reply: FastifyReply, uri: string) => {
    const u = new URL(uri)
    const src = u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : u.protocol
    reply.header('Content-Security-Policy', PANEL_CSP.replace('{n}', req.ctx?.nonce ?? '').replace("form-action 'self'", `form-action 'self' ${src}`))
  }
  const page = (req: FastifyRequest, reply: FastifyReply, title: string, body: ReturnType<typeof html>, code = 200) =>
    sendHtml(reply.header('Cache-Control', 'no-store'), panelLayout(req.ctx, { title, active: 'account', path: '/oauth/authorize', body }), code)

  app.get('/oauth/authorize', async (req, reply) => {
    if (!open(reply)) return reply
    const q = req.query as Record<string, unknown>
    const r = readParams(q)
    if (!r.ok) return page(req, reply, 'túbio', html`<h1>No se puede conectar</h1><p class="muted">${r.error}. Vuelve a la aplicación e inténtalo de nuevo.</p>`, 400)
    if (q.response_type !== 'code') return back(reply, r.p.redirect_uri, { error: 'unsupported_response_type', state: r.p.state })
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(r.p.code_challenge)) return back(reply, r.p.redirect_uri, { error: 'invalid_request', error_description: 'PKCE S256 obligatorio', state: r.p.state })
    await userGuard(req, reply)
    if (reply.sent) return reply
    const user = req.ctx.user as User
    const lim = limitsOf(db, user, deps.now())
    if (!lim.api) return page(req, reply, 'túbio', html`<h1>Conectar ${r.clientName}</h1><p>La API y MCP vienen con el plan Negocio.</p><p><a class="btn btn-primary" href="/panel/plan">Ver planes</a></p>`, 402)
    const scopes = r.p.scope.split(' ')
    allowRedirectTarget(req, reply, r.p.redirect_uri)
    return page(req, reply, 'Conectar aplicación', html`<h1>Conectar «${r.clientName}» a tu cuenta</h1>
<p>Esta aplicación podrá, en nombre de <strong>${user.email}</strong>:</p>
<ul>${scopes.includes('read') ? html`<li>Ver tus enlaces, páginas, estadísticas y datos recopilados.</li>` : ''}${scopes.includes('write') ? html`<li>Crear, cambiar y borrar enlaces, páginas y bloques.</li>` : ''}</ul>
<p>Al aprobar, el acceso se entrega a <strong><code>${new URL(r.p.redirect_uri).origin === 'null' ? new URL(r.p.redirect_uri).protocol : new URL(r.p.redirect_uri).origin}</code></strong>. El nombre «${r.clientName}» lo escribió la propia aplicación: aprueba sólo si tú iniciaste esta conexión desde ella y esa dirección es la que esperas.</p>
<p class="muted">Puedes revocar el acceso cuando quieras en Cuenta → API.</p>
<form method="post" action="/oauth/authorize" class="btn-row">${csrfField(req.ctx)}
<input type="hidden" name="client_id" value="${r.p.client_id}"><input type="hidden" name="redirect_uri" value="${r.p.redirect_uri}"><input type="hidden" name="state" value="${r.p.state}">
<input type="hidden" name="code_challenge" value="${r.p.code_challenge}"><input type="hidden" name="scope" value="${r.p.scope}">
<button class="btn btn-primary" name="decision" value="approve" type="submit">Permitir</button>
<button class="btn" name="decision" value="deny" type="submit">Cancelar</button></form>`)
  })

  app.post('/oauth/authorize', { preHandler: userGuard }, async (req, reply) => {
    if (!open(reply)) return reply
    const body = (req.body ?? {}) as Record<string, unknown>
    const r = readParams(body)
    if (!r.ok) return page(req, reply, 'túbio', html`<h1>No se puede conectar</h1><p class="muted">${r.error}.</p>`, 400)
    allowRedirectTarget(req, reply, r.p.redirect_uri)
    if (field(body, 'decision') !== 'approve') return back(reply, r.p.redirect_uri, { error: 'access_denied', state: r.p.state })
    const user = req.ctx.user as User
    if (!limitsOf(db, user, deps.now()).api || !/^[A-Za-z0-9_-]{43}$/.test(r.p.code_challenge)) return back(reply, r.p.redirect_uri, { error: 'access_denied', state: r.p.state })
    const code = randomToken(32)
    db.prepare('INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at) VALUES (?,?,?,?,?,?,?)')
      .run(sha256(code), r.p.client_id, user.id, r.p.redirect_uri, r.p.code_challenge, r.p.scope, deps.now() + CODE_TTL)
    audit(db, { actorId: user.id, userId: user.id, action: 'oauth.authorize', target: r.p.client_id, meta: { scope: r.p.scope } }, deps.now())
    return back(reply, r.p.redirect_uri, { code, state: r.p.state })
  })

  // ---------- token ----------
  app.post('/oauth/token', noCsrf(60), async (req, reply) => {
    if (!open(reply)) return reply
    cors(req, reply, base)
    const b = (req.body ?? {}) as Record<string, unknown>
    const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '')
    const now = deps.now()
    const clientId = s('client_id')
    const client = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as { client_id: string } | undefined
    if (!client) return jerr(reply, 401, 'invalid_client')

    if (s('grant_type') === 'authorization_code') {
      const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256(s('code'))) as { id: number; client_id: string; user_id: number; redirect_uri: string; code_challenge: string; scope: string; expires_at: number; used_at: number | null } | undefined
      if (!row || row.client_id !== clientId) return jerr(reply, 400, 'invalid_grant')
      if (row.used_at) { // código reusado: se revoca lo que ya salió de él
        db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(now, `code:${row.id}`)
        return jerr(reply, 400, 'invalid_grant', 'código ya usado')
      }
      if (row.expires_at <= now || row.redirect_uri !== s('redirect_uri') || !pkceOk(s('code_verifier'), row.code_challenge)) return jerr(reply, 400, 'invalid_grant')
      if (db.prepare('UPDATE oauth_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, row.id).changes !== 1) return jerr(reply, 400, 'invalid_grant')
      const user = findUserById(db, row.user_id)
      if (!user || user.status !== 'active') return jerr(reply, 400, 'invalid_grant')
      return reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(issue(deps, { userId: user.id, clientId, family: `code:${row.id}`, scope: row.scope }))
    }

    if (s('grant_type') === 'refresh_token') {
      const m = /^tbr_([a-z0-9]{8})_([A-Za-z0-9_-]{32,64})$/.exec(s('refresh_token'))
      const row = m ? (db.prepare('SELECT * FROM oauth_tokens WHERE refresh_prefix = ?').get(m[1]) as TokenRow | undefined) : undefined
      if (!m || !row || row.client_id !== clientId || !safeEqual(sha256(m[2] as string), row.refresh_hash)) return jerr(reply, 400, 'invalid_grant')
      if (row.refresh_used_at) { // refresh ya rotado y vuelto a presentar: se asume robo, cae toda la familia
        db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(now, row.family)
        return jerr(reply, 400, 'invalid_grant', 'refresh_token ya usado')
      }
      if (row.revoked_at || row.refresh_expires <= now) return jerr(reply, 400, 'invalid_grant')
      const user = findUserById(db, row.user_id)
      if (!user || user.status !== 'active') return jerr(reply, 400, 'invalid_grant')
      if (db.prepare('UPDATE oauth_tokens SET refresh_used_at = ?, revoked_at = ? WHERE id = ? AND refresh_used_at IS NULL').run(now, now, row.id).changes !== 1) return jerr(reply, 400, 'invalid_grant')
      return reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(issue(deps, { userId: user.id, clientId, family: row.family, scope: row.scope }))
    }
    return jerr(reply, 400, 'unsupported_grant_type')
  })

  // RFC 7009: siempre 200; revoca la familia entera
  app.post('/oauth/revoke', noCsrf(60), async (req, reply) => {
    if (!open(reply)) return reply
    cors(req, reply, base)
    const tok = String(((req.body ?? {}) as Record<string, unknown>).token ?? '')
    const m = /^(tbo|tbr)_([a-z0-9]{8})_([A-Za-z0-9_-]{32,64})$/.exec(tok)
    if (m) {
      const col = m[1] === 'tbo' ? 'access' : 'refresh'
      const row = db.prepare(`SELECT family, ${col}_hash AS h FROM oauth_tokens WHERE ${col}_prefix = ?`).get(m[2]) as { family: string; h: string } | undefined
      if (row && safeEqual(sha256(m[3] as string), row.h)) db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(deps.now(), row.family)
    }
    return reply.code(200).send({})
  })
}

/** Apps conectadas de una persona (para Cuenta → API): una fila por familia viva. */
export function connectedApps(deps: AppDeps, userId: number) {
  return deps.db.prepare(`SELECT MIN(t.id) AS id, c.name, t.scope, MIN(t.created_at) AS since, MAX(t.last_used_at) AS last_used
    FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
    WHERE t.user_id = ? AND t.revoked_at IS NULL GROUP BY t.family ORDER BY since DESC`).all(userId) as { id: number; name: string; scope: string; since: number; last_used: number | null }[]
}

export function revokeApp(deps: AppDeps, userId: number, tokenId: number): void {
  const fam = deps.db.prepare('SELECT family FROM oauth_tokens WHERE id = ? AND user_id = ?').get(tokenId, userId) as { family: string } | undefined
  if (fam) deps.db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(deps.now(), fam.family)
}
