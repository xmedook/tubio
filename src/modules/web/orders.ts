import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AppDeps } from '../../app.ts'
import { html, type SafeHtml } from '../../lib/html.ts'
import { fld, fldSelect } from '../../views/sitio-ui.ts'
import { ic } from '../../views/sprite.ts'
import { csrfField, powAttr, powField } from '../../views/ui.ts'
import { powOk, sendHtml, type Ctx } from '../../web/context.ts'
import { field } from '../../web/forms.ts'
import { siteShell } from '../home/shell-site.ts'
import { zammadTicket } from '../help/routes.ts'
import { newReference } from '../plans/billing.ts'
import { money } from '../plans/routes.ts'
import { allowStripeFormAction, stripeApi, stripeOn } from '../plans/stripe.ts'
import { audit } from '../settings/repo.ts'
import { registerWebAdmin } from './admin.ts'
import { arranqueUrl, registerWebArranque } from './arranque.ts'
import { isWebPackage, PACKAGES, WEB_PACKAGES, webOpen, type WebPackage } from './packages.ts'

/**
 * túbio Web: sitios hechos por el equipo (Landing, Básico, Negocio, Tienda).
 * Compra sin cuenta: correo + datos del negocio → pedido pendiente → Stripe Checkout (mode payment).
 * El webhook de Stripe (plans/checkout.ts) llama a markWebOrderPaid cuando metadata.kind === 'web'.
 * Todo /web responde 404 mientras TUBIO_WEB_OPEN no sea "1".
 */

export type WebOrder = {
  id: number
  reference: string
  package: WebPackage
  amount: number
  currency: string
  email: string
  name: string
  business: string
  giro: string
  whatsapp: string
  utm: string
  status: 'pending' | 'paid' | 'refunded' | 'cancelled'
  build_status: string
  stripe_session: string | null
  payment_intent: string | null
  ticket: string | null
  brief: string
  brief_at: number | null
  notes: string
  created_at: number
  paid_at: number | null
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid'] as const
const supportTo = () => process.env.TUBIO_SUPPORT_EMAIL || process.env.TUBIO_CONTACT_EMAIL || 'hola@tubio.link'

/** Sólo dígitos; 10 dígitos MX → 52 + número. Devuelve '' si no parece teléfono. */
export function normWhatsapp(s: string): string {
  const d = s.replace(/\D/g, '')
  if (d.length === 10) return `52${d}`
  if (d.length >= 11 && d.length <= 15) return d
  return ''
}

function pickUtm(q: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of UTM_KEYS) {
    const v = q[k]
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 120)
  }
  return out
}

export function findWebOrder(deps: AppDeps, id: number): WebOrder | undefined {
  return deps.db.prepare('SELECT * FROM web_orders WHERE id = ?').get(id) as WebOrder | undefined
}

/**
 * Pago confirmado por Stripe. Idempotente: un reintento del webhook no repite correo ni ticket.
 * Devuelve 'ok' | 'noop' (ya estaba pagado o no existe) | 'mismatch' (monto o moneda no cuadran).
 */
export async function markWebOrderPaid(deps: AppDeps, orderId: number, o: { amount_total?: number; currency?: string; payment_intent?: string; id?: string }): Promise<'ok' | 'noop' | 'mismatch'> {
  const { db } = deps
  const ord = findWebOrder(deps, orderId)
  if (!ord || ord.status !== 'pending') return 'noop'
  if (o.amount_total !== ord.amount || (o.currency ?? '').toUpperCase() !== ord.currency) return 'mismatch'
  const now = deps.now()
  // el UPDATE condicionado es el candado: dos webhooks simultáneos no pasan los dos
  const r = db.prepare("UPDATE web_orders SET status = 'paid', paid_at = ?, payment_intent = ? WHERE id = ? AND status = 'pending'").run(now, o.payment_intent ?? null, ord.id)
  if (r.changes !== 1) return 'noop'
  audit(db, { actorId: null, action: 'web.paid', target: `web_order:${ord.id}`, meta: { reference: ord.reference, package: ord.package, amount: ord.amount } }, now)
  const pkg = PACKAGES[ord.package]
  const total = money('es-MX', ord.amount, ord.currency)
  const ticket = await zammadTicket(deps, {
    email: ord.email,
    title: `[túbio Web] ${pkg.name} · ${ord.business || ord.email} · ${ord.reference}`,
    body: [
      `Pedido pagado ${ord.reference} — paquete ${pkg.name} (${total}, IVA incluido).`,
      `Nombre: ${ord.name || '—'}`,
      `Negocio: ${ord.business || '—'}`,
      `Giro: ${ord.giro || '—'}`,
      `WhatsApp: ${ord.whatsapp || '—'}`,
      `Correo: ${ord.email}`,
      `Origen: ${ord.utm}`,
      '',
      'Siguiente paso: pedir materiales (logo, fotos, textos) con el formulario de arranque.',
    ].join('\n'),
    tags: ['tubio', 'web', `web-${ord.package}`],
  })
  if (ticket) db.prepare('UPDATE web_orders SET ticket = ? WHERE id = ?').run(ticket, ord.id)
  await deps.mailer.send({
    to: ord.email,
    subject: `Recibimos tu pago · túbio Web ${pkg.name} (${ord.reference})`,
    text: [
      `Hola${ord.name ? ` ${ord.name}` : ''}:`,
      '',
      `Tu pago de ${total} por el paquete ${pkg.name} quedó registrado con la referencia ${ord.reference}.`,
      'El siguiente paso es tuyo: cuéntanos de tu negocio y mándanos logo, fotos y textos en esta liga (es personal, no la compartas):',
      '',
      arranqueUrl(deps, ord.reference),
      '',
      'Tu sitio queda listo 7 días hábiles después de recibir tus materiales. Si prefieres, responde este correo con los archivos adjuntos.',
    ].join('\n'),
    replyTo: supportTo(),
    button: 'Mandar mis materiales',
  })
  await deps.mailer.send({
    to: supportTo(),
    replyTo: ord.email,
    subject: `[túbio Web] pedido pagado ${ord.reference} · ${pkg.name} · ${total}`,
    text: [`${ord.business || '—'} (${ord.giro || 'sin giro'})`, `${ord.name || '—'} · ${ord.email} · WhatsApp ${ord.whatsapp || '—'}`, `Ticket: ${ticket ?? 'no se creó (revisar Zammad)'}`, `Origen: ${ord.utm}`].join('\n'),
  })
  return 'ok'
}

export function registerWeb(app: FastifyInstance, deps: AppDeps): void {
  const { db } = deps
  registerWebArranque(app, deps)
  registerWebAdmin(app, deps)

  function shell(ctx: Ctx, title: string, path: string, body: SafeHtml, pow = false): SafeHtml {
    return siteShell(ctx, { title: `${title} · túbio Web`, description: 'Tu sitio web hecho por nosotros, listo en 7 días hábiles.', path, body: html`<section class="sec" style="border-top:0"><div class="wrap" style="max-width:720px">${body}</div></section>`, mainHref: '/web', noindex: true, scripts: pow ? ['pow.js'] : [] })
  }

  // Provisional hasta TBW-21 (páginas /web con la maqueta de design): lista de paquetes y botón de compra.
  app.get('/web', async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const { locale } = req.ctx
    const qs = new URLSearchParams(pickUtm(req.query as Record<string, unknown>)).toString()
    reply.header('Cache-Control', 'private, no-store')
    return sendHtml(reply, shell(req.ctx, 'Sitios web', '/web', html`<h1 class="h2" style="margin-bottom:8px">Tu sitio web, hecho por nosotros</h1>
<p class="p" style="margin-bottom:20px">Eliges paquete, pagas y en 7 días hábiles tienes tu sitio publicado.</p>
<div class="grid g2">${WEB_PACKAGES.map((s) => {
      const p = PACKAGES[s]
      return html`<div class="card" style="display:grid;gap:10px;align-content:start"><h2 class="h4">${p.name}</h2><p class="p sm">${p.summary}</p><p><strong>${money(locale, p.amount, 'MXN')}</strong> <span class="sm">IVA incluido · ${p.pages}</span></p>
<ul class="p sm">${p.includes.map((i) => html`<li>${i}</li>`)}</ul>
<a class="btn btn-b" href="/web/comprar?paquete=${s}${qs ? `&${qs}` : ''}">Quiero ${p.name} ${ic('ar')}</a></div>`
    })}</div>`))
  })

  function buyPage(req: FastifyRequest, reply: FastifyReply, pkg: WebPackage, opts: { error?: string; values?: Record<string, string>; utm?: Record<string, string> } = {}, code = 200) {
    const ctx = req.ctx
    const p = PACKAGES[pkg]
    const v = opts.values ?? {}
    const pow = ctx.pow()
    reply.header('Cache-Control', 'private, no-store')
    allowStripeFormAction(req, reply)
    return sendHtml(reply, shell(ctx, `Comprar ${p.name}`, '/web/comprar', html`<h1 class="h2" style="margin-bottom:8px">túbio Web ${p.name}</h1>
<p class="p" style="margin-bottom:20px">${p.summary} <strong>${money(ctx.locale, p.amount, 'MXN')}</strong> IVA incluido, pago único con tarjeta.</p>
<form class="form" method="post" action="/web/comprar" novalidate${powAttr(pow)}>${csrfField(ctx)}
${opts.error ? html`<div class="al crit" role="alert">${ic('alert')}<div>${opts.error}</div></div>` : ''}
${fldSelect({ ctx, name: 'paquete', label: 'Paquete', value: pkg, options: WEB_PACKAGES.map((s) => ({ value: s, label: `${PACKAGES[s].name} · ${money(ctx.locale, PACKAGES[s].amount, 'MXN')}` })) })}
${fld({ ctx, name: 'email', type: 'email', label: 'Correo', value: v.email ?? '', autocomplete: 'email', maxlength: 254 })}
${fld({ ctx, name: 'name', label: 'Tu nombre', value: v.name ?? '', autocomplete: 'name', maxlength: 120 })}
${fld({ ctx, name: 'business', label: 'Nombre del negocio', value: v.business ?? '', autocomplete: 'organization', maxlength: 120 })}
${fld({ ctx, name: 'giro', label: 'Giro (qué vendes o qué haces)', value: v.giro ?? '', maxlength: 120 })}
${fld({ ctx, name: 'whatsapp', type: 'tel', label: 'WhatsApp', value: v.whatsapp ?? '', autocomplete: 'tel', inputmode: 'tel', maxlength: 20 })}
${Object.entries(opts.utm ?? {}).map(([k, val]) => html`<input type="hidden" name="${k}" value="${val}">`)}
${powField(ctx, pow)}<button class="btn btn-b" type="submit">Ir a pagar ${ic('ar')}</button></form>`, true), code)
  }

  app.get('/web/comprar', async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const q = req.query as Record<string, unknown>
    const pkg = isWebPackage(q.paquete) ? q.paquete : 'basico'
    return buyPage(req, reply, pkg, { utm: pickUtm(q) })
  })

  app.post('/web/comprar', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const ctx = req.ctx
    const b = req.body
    const pkgIn = field(b, 'paquete')
    const pkg: WebPackage = isWebPackage(pkgIn) ? pkgIn : 'basico'
    const values = {
      email: field(b, 'email').trim().toLowerCase().slice(0, 254),
      name: field(b, 'name').trim().slice(0, 120),
      business: field(b, 'business').trim().slice(0, 120),
      giro: field(b, 'giro').trim().slice(0, 120),
      whatsapp: field(b, 'whatsapp').trim().slice(0, 20),
    }
    const utm = pickUtm(Object.fromEntries(UTM_KEYS.map((k) => [k, field(b, k)])))
    const fail = (error: string, code = 422) => buyPage(req, reply, pkg, { error, values, utm }, code)
    if (!powOk(deps, b)) return fail('No pudimos comprobar el envío. Intenta de nuevo.', 400)
    if (!isWebPackage(pkgIn)) return fail('Elige un paquete.')
    if (!EMAIL.test(values.email)) return fail('Escribe un correo válido.')
    if (values.business.length < 2) return fail('Escribe el nombre de tu negocio.')
    const wa = normWhatsapp(values.whatsapp)
    if (!wa) return fail('Escribe tu WhatsApp a 10 dígitos.')
    if (!stripeOn()) return fail('El pago con tarjeta no está disponible en este momento. Escríbenos a ' + supportTo() + '.', 503)

    const p = PACKAGES[pkg]
    const now = deps.now()
    let ref = newReference().replace(/^TB/, 'TW')
    while (db.prepare('SELECT 1 FROM web_orders WHERE reference = ?').get(ref)) ref = newReference().replace(/^TB/, 'TW')
    const id = Number(
      db
        .prepare('INSERT INTO web_orders (reference, package, amount, currency, email, name, business, giro, whatsapp, utm, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ref, pkg, p.amount, 'MXN', values.email, values.name, values.business, values.giro, wa, JSON.stringify(utm), now).lastInsertRowid,
    )
    audit(db, { actorId: null, action: 'web.created', target: `web_order:${id}`, meta: { reference: ref, package: pkg } }, now)
    const base = deps.config.baseUrl
    try {
      const s = await stripeApi<{ id: string; url: string }>(deps, 'POST', 'checkout/sessions', {
        mode: 'payment',
        // sin conversión de moneda: el webhook exige amount_total y currency exactos (MXN)
        adaptive_pricing: { enabled: false },
        client_reference_id: ref,
        customer_email: values.email,
        locale: 'es-419',
        line_items: [{ quantity: 1, price_data: { currency: 'mxn', unit_amount: p.amount, product_data: { name: `túbio Web ${p.name}`, description: p.summary } } }],
        metadata: { app: 'tubio', kind: 'web', order_id: id, reference: ref, package: pkg },
        payment_intent_data: { description: `túbio Web ${p.name} ${ref}`, metadata: { app: 'tubio', kind: 'web', order_id: id, reference: ref } },
        success_url: `${base}/web/gracias?ref=${ref}`,
        cancel_url: `${base}/web/comprar?paquete=${pkg}`,
        expires_at: Math.floor(now / 1000) + 3600,
      }, `tubio-web-${ref}`)
      db.prepare('UPDATE web_orders SET stripe_session = ? WHERE id = ?').run(s.id, id)
      return reply.redirect(s.url, 303)
    } catch (e) {
      req.log.error({ err: String(e), order: id }, 'stripe checkout web')
      db.prepare("UPDATE web_orders SET status = 'cancelled', notes = 'stripe no abrió el checkout' WHERE id = ?").run(id)
      return fail('No pudimos abrir el pago. Intenta de nuevo en unos minutos.', 502)
    }
  })

  // Sin datos personales: sólo referencia, paquete y estado (la referencia viaja en la URL de Stripe).
  app.get('/web/gracias', async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    const ref = String((req.query as { ref?: string }).ref ?? '').trim().toUpperCase()
    const ord = /^TW[A-Z0-9]{8}$/.test(ref) ? (db.prepare('SELECT * FROM web_orders WHERE reference = ?').get(ref) as WebOrder | undefined) : undefined
    if (!ord) return reply.callNotFound()
    const p = PACKAGES[ord.package]
    reply.header('Cache-Control', 'private, no-store')
    return sendHtml(reply, shell(req.ctx, 'Gracias', '/web/gracias', ord.status === 'paid'
      ? html`<h1 class="h2" style="margin-bottom:14px">¡Listo! Recibimos tu pago</h1><div class="al ok" role="status">${ic('check')}<div>Pedido <strong>${ord.reference}</strong> · túbio Web ${p.name}. Te mandamos un correo con los siguientes pasos.</div></div>`
      : html`<h1 class="h2" style="margin-bottom:14px">Estamos confirmando tu pago</h1><div class="al info" role="status">${ic('info')}<div>Pedido <strong>${ord.reference}</strong> · túbio Web ${p.name}. En cuanto el banco lo confirme te llega un correo; puedes cerrar esta página.</div></div>`))
  })
}
