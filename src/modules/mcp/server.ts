import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { AppDeps } from '../../app.ts'
import { BLOCK_BY_TYPE, BLOCKS } from '../bio/blocks.ts'
import { limitsOf } from '../plans/limits.ts'
import { cors, mcpOpen, originAllowed, resolveBearer, type Scope } from './oauth.ts'

/**
 * Servidor MCP de túbio (Streamable HTTP, sin estado, JSON-RPC 2.0) en POST /mcp. Cada herramienta llama a la API REST v1
 * con la misma credencial del cliente (token OAuth o llave de API), así el plan, los límites y las validaciones son los mismos.
 * Alcance: «read» sólo lee; «write» además crea, cambia y borra.
 */

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER = { name: 'túbio', title: 'túbio', version: '1.0.0' }
const INSTRUCTIONS = 'túbio: enlaces cortos, páginas de bio y minisitios con estadísticas. Usa list_links para ver lo que existe, create_link para crear un enlace corto o una página bio, y bio_block_types antes de add_bio_block. Borrar es permanente: confirma con la persona antes de usar delete_*.'

const id = z.number().int().positive().describe('ID numérico')
const linkFields = {
  alias: z.string().max(60).optional().describe('Parte final de la liga (tubio.link/<alias>); si se omite, túbio genera una'),
  title: z.string().max(200).optional(),
  target_url: z.string().max(2000).optional().describe('Destino de un enlace corto (http/https)'),
  redirect_code: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).optional(),
  is_enabled: z.boolean().optional(),
  starts_at: z.string().nullable().optional().describe('ISO 8601; null para quitar'),
  ends_at: z.string().nullable().optional().describe('ISO 8601; null para quitar'),
  click_limit: z.number().int().positive().nullable().optional(),
  password: z.string().max(200).nullable().optional().describe('Contraseña para abrir el enlace; null o "" la quita'),
  is_sensitive: z.boolean().optional(),
  utm: z.record(z.string(), z.string()).optional().describe('utm_source, utm_medium, utm_campaign, utm_content, utm_term'),
  project_id: z.number().int().nullable().optional(),
}

type Tool = {
  name: string
  title: string
  description: string
  scope: Scope
  schema: z.ZodObject
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false }
  /** método, ruta y cuerpo/consulta de la API REST */
  call: (a: any) => { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; body?: unknown } | { local: () => unknown }
}

const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}
const RO = { readOnlyHint: true, openWorldHint: false } as const
const RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const
const DEL = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const

export const TOOLS: Tool[] = [
  { name: 'get_account', title: 'Mi cuenta', description: 'Datos de la cuenta, límites del plan y uso actual.', scope: 'read', schema: z.object({}), annotations: RO, call: () => ({ method: 'GET', url: '/api/v1/me' }) },
  { name: 'list_links', title: 'Listar enlaces', description: 'Lista enlaces cortos y páginas bio de la cuenta, con clics. Filtra por tipo o texto.', scope: 'read',
    schema: z.object({ kind: z.enum(['short', 'bio', 'file', 'vcard', 'event']).optional(), q: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).optional() }), annotations: RO,
    call: (a) => ({ method: 'GET', url: `/api/v1/links${qs(a)}` }) },
  { name: 'get_link', title: 'Ver enlace', description: 'Un enlace o página por ID.', scope: 'read', schema: z.object({ id }), annotations: RO, call: (a) => ({ method: 'GET', url: `/api/v1/links/${a.id}` }) },
  { name: 'create_link', title: 'Crear enlace', description: 'Crea un enlace corto (kind "short", requiere target_url) o una página bio (kind "bio"). Devuelve la URL pública.', scope: 'write',
    schema: z.object({ kind: z.enum(['short', 'bio']).optional().describe('Por defecto short'), ...linkFields }), annotations: RW, call: (a) => ({ method: 'POST', url: '/api/v1/links', body: a }) },
  { name: 'update_link', title: 'Editar enlace', description: 'Cambia campos de un enlace corto o página bio. Sólo se modifican los campos enviados.', scope: 'write',
    schema: z.object({ id, ...linkFields }), annotations: { ...RW, idempotentHint: true }, call: ({ id: i, ...rest }) => ({ method: 'PATCH', url: `/api/v1/links/${i}`, body: rest }) },
  { name: 'delete_link', title: 'Borrar enlace', description: 'Borra un enlace o página y sus estadísticas. Permanente: confirma antes.', scope: 'write', schema: z.object({ id }), annotations: DEL, call: (a) => ({ method: 'DELETE', url: `/api/v1/links/${a.id}` }) },
  { name: 'get_link_stats', title: 'Estadísticas del enlace', description: 'Clics, series por día y desgloses (países, dispositivos, orígenes) de un enlace. Fechas YYYY-MM-DD.', scope: 'read',
    schema: z.object({ id, from: z.string().optional(), to: z.string().optional() }), annotations: RO, call: ({ id: i, ...r }) => ({ method: 'GET', url: `/api/v1/links/${i}/stats${qs(r)}` }) },
  { name: 'bio_block_types', title: 'Tipos de bloque', description: 'Tipos de bloque disponibles para páginas bio y sus campos. Consúltalo antes de add_bio_block.', scope: 'read', schema: z.object({}), annotations: RO,
    call: () => ({ local: () => BLOCKS.filter((b) => !b.hidden).map((b) => ({ type: b.type, group: b.group, fields: b.fields.map((f) => ({ name: f.name, kind: f.kind, ...('required' in f && f.required ? { required: true } : {}), ...('max' in f ? { max: f.max } : {}), ...('options' in f ? { options: f.options } : {}) })), needs_upload: b.fields.some((f) => ['image', 'images', 'file'].includes(f.kind)) })) }) },
  { name: 'list_bio_blocks', title: 'Bloques de una página bio', description: 'Bloques de una página bio, en orden, con sus clics.', scope: 'read', schema: z.object({ id }), annotations: RO, call: (a) => ({ method: 'GET', url: `/api/v1/links/${a.id}/blocks` }) },
  { name: 'add_bio_block', title: 'Añadir bloque', description: 'Añade un bloque a una página bio. Los bloques que piden imágenes o archivos no se pueden crear por aquí.', scope: 'write',
    schema: z.object({ id, type: z.string().max(60), data: z.record(z.string(), z.unknown()).describe('Campos del bloque según bio_block_types') }), annotations: RW,
    call: ({ id: i, type, data }) => ({ method: 'POST', url: `/api/v1/links/${i}/blocks`, body: { type, data } }) },
  { name: 'delete_bio_block', title: 'Borrar bloque', description: 'Borra un bloque de una página bio. Permanente.', scope: 'write', schema: z.object({ id }), annotations: DEL, call: (a) => ({ method: 'DELETE', url: `/api/v1/blocks/${a.id}` }) },
  { name: 'list_projects', title: 'Proyectos', description: 'Proyectos (carpetas) de la cuenta, para agrupar enlaces con project_id.', scope: 'read', schema: z.object({}), annotations: RO, call: () => ({ method: 'GET', url: '/api/v1/projects' }) },
  { name: 'list_collected_data', title: 'Datos recopilados', description: 'Respuestas de formularios, suscripciones y reservas recibidas en tus páginas (contiene datos personales de terceros). Filtra con since (ISO 8601).', scope: 'read',
    schema: z.object({ since: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }), annotations: RO, call: (a) => ({ method: 'GET', url: `/api/v1/data${qs(a)}` }) },
  { name: 'render_qr', title: 'Generar QR', description: 'Genera un código QR en SVG. kind: url, text, phone, sms, email, whatsapp, wifi, vcard, location, event, crypto o paypal; data según el tipo (por ejemplo {url:"https://…"}).', scope: 'read',
    schema: z.object({ kind: z.string().max(20), data: z.record(z.string(), z.unknown()), style: z.record(z.string(), z.unknown()).optional() }), annotations: RO, call: (a) => ({ method: 'POST', url: '/api/v1/qr/render', body: { ...a, format: 'svg' } }) },
]

const TOOL_LIST = TOOLS.map((t) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: z.toJSONSchema(t.schema, { io: 'input' }),
  annotations: t.annotations,
}))

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, any> }
const ok = (rid: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id: rid, result })
const bad = (rid: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: rid ?? null, error: { code, message } })

export function registerMcp(app: FastifyInstance, deps: AppDeps): void {
  const base = deps.config.baseUrl
  const metadata = `${base}/.well-known/oauth-protected-resource`
  const opts = { config: { csrf: false, rateLimit: { max: 240, timeWindow: '1 minute', keyGenerator: (r: FastifyRequest) => String(r.headers.authorization ?? r.ip).slice(0, 24) } } }

  const unauthorized = (reply: FastifyReply, desc?: string) =>
    reply.code(401).header('WWW-Authenticate', `Bearer resource_metadata="${metadata}", scope="read write"${desc ? `, error="invalid_token"` : ''}`).send(bad(null, -32001, desc ?? 'unauthorized'))

  app.options('/mcp', opts, async (req, reply) => { cors(req, reply, base); return reply.code(204).send() })
  for (const m of ['get', 'delete'] as const) {
    app[m]('/mcp', opts, async (_req, reply) => (mcpOpen() ? reply.code(405).header('Allow', 'POST, OPTIONS').send({ error: 'method_not_allowed' }) : reply.callNotFound()))
  }

  app.post('/mcp', opts, async (req, reply) => {
    if (!mcpOpen()) return reply.callNotFound()
    const origin = req.headers.origin
    if (origin && !originAllowed(origin, base)) return reply.code(403).send(bad(null, -32000, 'origin not allowed'))
    cors(req, reply, base)
    reply.header('Cache-Control', 'no-store')

    const auth = resolveBearer(deps, req.headers.authorization)
    if (auth === 'unauthorized') return unauthorized(reply, req.headers.authorization ? 'invalid or expired token' : undefined)
    if (!limitsOf(deps.db, auth.user, deps.now()).api) return reply.code(402).send(bad(null, -32002, 'plan_required: la API y MCP vienen con el plan Negocio'))

    const body = req.body as Rpc | Rpc[] | undefined
    if (body === undefined || body === null || typeof body !== 'object') return reply.code(400).send(bad(null, -32700, 'parse error'))
    const handle = async (m: Rpc): Promise<unknown | null> => {
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return bad(m?.id, -32600, 'invalid request')
      const isNote = m.id === undefined
      switch (m.method) {
        case 'initialize': {
          const want = String(m.params?.protocolVersion ?? '')
          return ok(m.id, { protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS })
        }
        case 'ping': return ok(m.id, {})
        case 'tools/list': return ok(m.id, { tools: TOOL_LIST })
        case 'tools/call': return ok(m.id, await callTool(String(m.params?.name ?? ''), m.params?.arguments ?? {}, req, auth.scope))
        default: return isNote ? null : bad(m.id, -32601, `method not found: ${m.method}`)
      }
    }
    const out = Array.isArray(body) ? (await Promise.all(body.map(handle))).filter((x) => x !== null) : await handle(body)
    if (out === null || (Array.isArray(out) && out.length === 0)) return reply.code(202).send()
    return reply.send(out)
  })

  const result = (data: unknown, isError = false) => ({
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
    ...(typeof data === 'object' && data !== null && !Array.isArray(data) && !isError ? { structuredContent: data } : {}),
    isError,
  })

  async function callTool(name: string, args: unknown, req: FastifyRequest, scope: Scope[]) {
    const tool = TOOLS.find((t) => t.name === name)
    if (!tool) return result(`Herramienta desconocida: ${name}`, true)
    if (!scope.includes(tool.scope)) return result(`Esta conexión sólo tiene permiso de lectura; «${name}» necesita permiso de escritura. Vuelve a conectar la aplicación y acepta el permiso completo.`, true)
    const parsed = tool.schema.safeParse(args)
    if (!parsed.success) return result(`Argumentos inválidos: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(raíz)'}: ${i.message}`).join('; ')}`, true)
    const c = tool.call(parsed.data)
    if ('local' in c) return result({ items: c.local() })
    const res = await app.inject({
      method: c.method,
      url: c.url,
      headers: { authorization: String(req.headers.authorization), ...(c.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(c.body !== undefined ? { payload: JSON.stringify(c.body) } : {}),
    })
    const text = res.body
    if (res.statusCode >= 400) {
      let msg = `Error ${res.statusCode}`
      try { const e = JSON.parse(text) as { error?: { code?: string; details?: unknown } }; msg += `: ${e.error?.code ?? ''}${e.error?.details ? ' ' + JSON.stringify(e.error.details) : ''}` } catch { /* cuerpo no JSON */ }
      return result(msg.trim(), true)
    }
    if (res.statusCode === 204) return result({ ok: true })
    if ((res.headers['content-type'] ?? '').toString().includes('svg')) return result(text)
    try { return result(JSON.parse(text)) } catch { return result(text) }
  }
}

export { BLOCK_BY_TYPE }
