import type { FastifyInstance, FastifyReply } from 'fastify'
import type { AppDeps } from '../../app.ts'
import { hmac, safeEqual } from '../../lib/crypto.ts'
import { html } from '../../lib/html.ts'
import { fld, fldTextarea } from '../../views/sitio-ui.ts'
import { ic } from '../../views/sprite.ts'
import { csrfField } from '../../views/ui.ts'
import { sendHtml, type Ctx } from '../../web/context.ts'
import { field } from '../../web/forms.ts'
import { siteShell } from '../home/shell-site.ts'
import { audit } from '../settings/repo.ts'
import { PACKAGES, webOpen } from './packages.ts'
import type { WebOrder } from './orders.ts'

/**
 * Formulario de arranque de túbio Web (materiales del sitio). Sin cuenta: se entra con la liga del
 * correo de pago, /web/arranque?ref=TW…&k=<hmac>. Sólo texto y ligas: las fotos y el logo llegan por
 * una carpeta compartida o respondiendo el correo (cae en el ticket). Así no abrimos subidas anónimas.
 */

const FIELDS = [
  { name: 'about', label: '¿Qué hace tu negocio y para quién?', area: true, min: 20, max: 2000, hint: 'Dos o tres frases, como se lo contarías a un cliente nuevo.' },
  { name: 'services', label: 'Servicios o productos principales', area: true, min: 0, max: 2000, hint: 'Uno por renglón; con precio si quieres mostrarlo.' },
  { name: 'contact', label: 'Dirección, horario y teléfono que van en el sitio', area: true, min: 0, max: 1000 },
  { name: 'social', label: 'Redes sociales (ligas)', area: false, min: 0, max: 500 },
  { name: 'style', label: 'Colores o estilo que te gustan', area: false, min: 0, max: 300 },
  { name: 'examples', label: 'Sitios que te gustan (ligas)', area: false, min: 0, max: 500 },
  { name: 'domain', label: 'Dominio que quieres (si ya tienes uno, dinos cuál)', area: false, min: 0, max: 120 },
  { name: 'photos', label: 'Liga a tus fotos y logo (Drive, Dropbox, WeTransfer)', area: false, min: 0, max: 500, hint: 'También puedes responder el correo con los archivos adjuntos.' },
] as const
type Brief = Partial<Record<(typeof FIELDS)[number]['name'], string>>

/** Etapas en las que el cliente todavía puede editar sus materiales. */
const EDITABLE = ['nuevo', 'materiales']

export const arranqueKey = (deps: AppDeps, reference: string) => hmac(deps.config.secret, `web-arranque:${reference}`).slice(0, 32)
export const arranqueUrl = (deps: AppDeps, reference: string) => `${deps.config.baseUrl}/web/arranque?ref=${reference}&k=${arranqueKey(deps, reference)}`

const supportTo = () => process.env.TUBIO_SUPPORT_EMAIL || process.env.TUBIO_CONTACT_EMAIL || 'hola@tubio.link'

export function registerWebArranque(app: FastifyInstance, deps: AppDeps): void {
  const { db } = deps

  /** Pedido pagado cuya liga es válida; si no, undefined (404 sin decir por qué). */
  function orderOf(q: Record<string, unknown>): WebOrder | undefined {
    const ref = String(q.ref ?? '').trim().toUpperCase()
    const k = String(q.k ?? '')
    if (!/^TW[A-Z0-9]{8}$/.test(ref) || !safeEqual(k, arranqueKey(deps, ref))) return undefined
    const ord = db.prepare('SELECT * FROM web_orders WHERE reference = ?').get(ref) as WebOrder | undefined
    return ord?.status === 'paid' ? ord : undefined
  }

  function page(ctx: Ctx, reply: FastifyReply, ord: WebOrder, opts: { error?: string; values?: Brief; saved?: boolean } = {}, code = 200) {
    const v: Brief = opts.values ?? (JSON.parse(ord.brief || '{}') as Brief)
    const editable = EDITABLE.includes(ord.build_status)
    const action = `/web/arranque?ref=${ord.reference}&k=${arranqueKey(deps, ord.reference)}`
    reply.header('Cache-Control', 'private, no-store')
    reply.header('Referrer-Policy', 'no-referrer') // la liga lleva la llave
    const body = html`<h1 class="h2" style="margin-bottom:8px">Materiales de tu sitio</h1>
<p class="p" style="margin-bottom:20px">Pedido <strong>${ord.reference}</strong> · túbio Web ${PACKAGES[ord.package].name} · ${ord.business}</p>
${opts.saved ? html`<div class="al ok" role="status">${ic('check')}<div>Guardamos tus materiales. Empezamos a armar tu sitio y te escribimos con la primera versión.</div></div>` : ''}
${opts.error ? html`<div class="al crit" role="alert">${ic('alert')}<div>${opts.error}</div></div>` : ''}
${editable
  ? html`<form class="form" method="post" action="${action}" novalidate>${csrfField(ctx)}
${FIELDS.map((f) => (f.area
  ? fldTextarea({ ctx, name: f.name, label: f.label, value: v[f.name] ?? '', rows: 4, maxlength: f.max, required: f.min > 0, hint: 'hint' in f ? f.hint : undefined })
  : fld({ ctx, name: f.name, label: f.label, value: v[f.name] ?? '', maxlength: f.max, required: false, hint: 'hint' in f ? f.hint : undefined })))}
<button class="btn btn-b" type="submit">Guardar materiales ${ic('ar')}</button></form>`
  : html`<div class="al info" role="status">${ic('info')}<div>Ya estamos armando tu sitio con lo que nos mandaste. Para cambios, responde el correo de tu pedido.</div></div>`}`
    return sendHtml(reply, siteShell(ctx, { title: 'Materiales · túbio Web', description: 'Materiales de tu sitio', path: '/web/arranque', body: html`<section class="sec" style="border-top:0"><div class="wrap" style="max-width:720px">${body}</div></section>`, mainHref: '/web', noindex: true }), code)
  }

  app.get('/web/arranque', async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const ord = orderOf(req.query as Record<string, unknown>)
    if (!ord) return reply.callNotFound()
    return page(req.ctx, reply, ord)
  })

  app.post('/web/arranque', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const ord = orderOf(req.query as Record<string, unknown>)
    if (!ord) return reply.callNotFound()
    if (!EDITABLE.includes(ord.build_status)) return page(req.ctx, reply, ord, {}, 409)
    const values: Brief = {}
    for (const f of FIELDS) values[f.name] = field(req.body, f.name).trim().slice(0, f.max)
    const short = FIELDS.find((f) => (values[f.name] ?? '').length < f.min)
    if (short) return page(req.ctx, reply, ord, { error: `Cuéntanos un poco más en «${short.label}».`, values }, 422)
    const now = deps.now()
    const first = !ord.brief_at
    db.prepare("UPDATE web_orders SET brief = ?, brief_at = ?, build_status = 'materiales' WHERE id = ?").run(JSON.stringify(values), now, ord.id)
    audit(db, { actorId: null, action: 'web.brief', target: `web_order:${ord.id}`, meta: { reference: ord.reference, first } }, now)
    await deps.mailer.send({
      to: supportTo(),
      replyTo: ord.email,
      subject: `[túbio Web] materiales ${first ? 'recibidos' : 'actualizados'} ${ord.reference}${ord.ticket ? ` · ticket ${ord.ticket}` : ''}`,
      text: [`${ord.business} · ${PACKAGES[ord.package].name} · ${ord.email}`, '', ...FIELDS.map((f) => `${f.label}\n${values[f.name] || '—'}`)].join('\n\n'),
    })
    return page(req.ctx, reply, { ...ord, brief: JSON.stringify(values), build_status: 'materiales' }, { saved: true, values })
  })
}
