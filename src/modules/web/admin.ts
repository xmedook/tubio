import type { FastifyInstance } from 'fastify'
import type { AppDeps } from '../../app.ts'
import { html } from '../../lib/html.ts'
import { formatDateTime } from '../../lib/i18n.ts'
import { panelLayout } from '../../views/layout.ts'
import { csrfField, emptyState } from '../../views/ui.ts'
import { adminGuard, sendHtml, setFlash } from '../../web/context.ts'
import { field } from '../../web/forms.ts'
import { actorOf } from '../auth/routes.ts'
import { money } from '../plans/routes.ts'
import { audit } from '../settings/repo.ts'
import { PACKAGES } from './packages.ts'
import type { WebOrder } from './orders.ts'

/**
 * Panel de pedidos de túbio Web (TBW-20), sólo admin: lista, detalle con el brief del cliente,
 * cambio de etapa de armado y notas internas. No toca cobros ni manda correos al cliente.
 */

export const BUILD_STAGES = ['nuevo', 'materiales', 'en_armado', 'v1_enviada', 'ajustes', 'publicado'] as const
const STAGE_LABEL: Record<string, string> = { nuevo: 'Nuevo', materiales: 'Materiales recibidos', en_armado: 'En armado', v1_enviada: 'V1 enviada', ajustes: 'Ajustes', publicado: 'Publicado' }
const PAY_LABEL: Record<string, string> = { pending: 'Pendiente de pago', paid: 'Pagado', refunded: 'Reembolsado', cancelled: 'Cancelado' }
const BRIEF_LABEL: Record<string, string> = {
  about: 'Qué hace el negocio', services: 'Servicios o productos', contact: 'Dirección, horario y teléfono', social: 'Redes sociales',
  style: 'Colores o estilo', examples: 'Sitios que le gustan', domain: 'Dominio', photos: 'Liga a fotos y logo',
}

export function registerWebAdmin(app: FastifyInstance, deps: AppDeps): void {
  const { db } = deps
  const orderOf = (id: unknown) => {
    const n = Number(id)
    return Number.isInteger(n) ? (db.prepare('SELECT * FROM web_orders WHERE id = ?').get(n) as WebOrder | undefined) : undefined
  }

  app.get('/admin/web', { preHandler: adminGuard }, async (req, reply) => {
    const ctx = req.ctx
    const { locale } = ctx
    const q = req.query as { etapa?: string; todos?: string }
    const stage = (BUILD_STAGES as readonly string[]).includes(q.etapa ?? '') ? q.etapa : undefined
    const all = q.todos === '1'
    const where = [all ? '1=1' : "status = 'paid'", stage ? 'build_status = ?' : '1=1'].join(' AND ')
    const rows = db.prepare(`SELECT * FROM web_orders WHERE ${where} ORDER BY COALESCE(paid_at, created_at) DESC LIMIT 200`).all(...(stage ? [stage] : [])) as WebOrder[]
    const counts = Object.fromEntries((db.prepare("SELECT build_status AS s, COUNT(*) AS n FROM web_orders WHERE status = 'paid' GROUP BY build_status").all() as { s: string; n: number }[]).map((r) => [r.s, r.n]))
    return sendHtml(reply, panelLayout(ctx, {
      title: 'Pedidos túbio Web',
      active: 'admin',
      path: '/admin/web',
      wide: true,
      body: html`<h1>Pedidos túbio Web</h1>
<nav class="btn-row"><a class="btn btn-sm" href="/admin/web"${!stage && !all ? html` aria-current="page"` : ''}>Pagados</a>
${BUILD_STAGES.map((s) => html`<a class="btn btn-sm" href="/admin/web?etapa=${s}"${stage === s ? html` aria-current="page"` : ''}>${STAGE_LABEL[s]} (${counts[s] ?? 0})</a>`)}
<a class="btn btn-sm" href="/admin/web?todos=1"${all ? html` aria-current="page"` : ''}>Todos</a></nav>
${rows.length === 0 ? emptyState('Sin pedidos en esta vista.', '') : html`<ul class="list">${rows.map((o) => html`<li><div class="grow">
  <div class="title"><a href="/admin/web/${o.id}">${o.reference}</a> <span class="tag">${PAY_LABEL[o.status] ?? o.status}</span> <span class="tag">${STAGE_LABEL[o.build_status] ?? o.build_status}</span></div>
  <div class="sub">${PACKAGES[o.package].name} · ${money(locale, o.amount, o.currency)} · ${o.business || '—'} · ${o.email} · ${formatDateTime(locale, o.paid_at ?? o.created_at, 'America/Mexico_City')}</div></div></li>`)}</ul>`}`,
    }))
  })

  app.get('/admin/web/:id', { preHandler: adminGuard }, async (req, reply) => {
    const o = orderOf((req.params as { id: string }).id)
    if (!o) return reply.callNotFound()
    const ctx = req.ctx
    const { locale } = ctx
    let brief: Record<string, string> = {}
    try { brief = JSON.parse(o.brief || '{}') as Record<string, string> } catch { /* brief dañado: se muestra vacío */ }
    const when = (ms: number | null) => (ms ? formatDateTime(locale, ms, 'America/Mexico_City') : '—')
    return sendHtml(reply, panelLayout(ctx, {
      title: `Pedido ${o.reference}`,
      active: 'admin',
      path: '/admin/web',
      wide: true,
      body: html`<p><a href="/admin/web">← Pedidos</a></p>
<h1>${o.reference} <span class="tag">${PAY_LABEL[o.status] ?? o.status}</span></h1>
<div class="card"><p><strong>${PACKAGES[o.package].name}</strong> · ${money(locale, o.amount, o.currency)} IVA incluido · pagado: ${when(o.paid_at)} · creado: ${when(o.created_at)}</p>
<p>${o.business || '—'} (${o.giro || 'sin giro'}) · ${o.name || '—'} · <a href="mailto:${o.email}">${o.email}</a> · WhatsApp ${o.whatsapp || '—'}</p>
<p class="sub">Ticket Zammad: ${o.ticket ?? '—'} · Origen: ${o.utm}</p></div>
<h2>Etapa de armado</h2>
<form class="card btn-row" method="post" action="/admin/web/${o.id}/etapa">${csrfField(ctx)}
<select name="etapa" aria-label="Etapa">${BUILD_STAGES.map((s) => html`<option value="${s}"${s === o.build_status ? html` selected` : ''}>${STAGE_LABEL[s]}</option>`)}</select>
<button class="btn btn-sm btn-primary" type="submit">Cambiar etapa</button></form>
<h2>Materiales del cliente</h2>
${o.brief_at ? html`<p class="sub">Guardados ${when(o.brief_at)}</p><dl class="card">${Object.entries(BRIEF_LABEL).map(([k, label]) => html`<dt><strong>${label}</strong></dt><dd style="white-space:pre-wrap;margin:0 0 10px">${brief[k] || '—'}</dd>`)}</dl>` : emptyState('El cliente todavía no manda sus materiales.', '')}
<h2>Notas internas</h2>
<form class="card" method="post" action="/admin/web/${o.id}/notas">${csrfField(ctx)}
<textarea name="notes" rows="6" maxlength="4000" aria-label="Notas internas" style="width:100%">${o.notes}</textarea>
<button class="btn btn-sm btn-primary" type="submit">Guardar notas</button></form>`,
    }))
  })

  app.post('/admin/web/:id/etapa', { preHandler: adminGuard }, async (req, reply) => {
    const o = orderOf((req.params as { id: string }).id)
    if (!o) return reply.callNotFound()
    const etapa = field(req.body, 'etapa')
    if (!(BUILD_STAGES as readonly string[]).includes(etapa)) return reply.code(422).send('Etapa inválida')
    if (o.status !== 'paid') return reply.code(409).send('Sólo pedidos pagados')
    if (etapa !== o.build_status) {
      db.prepare('UPDATE web_orders SET build_status = ? WHERE id = ?').run(etapa, o.id)
      audit(db, { actorId: actorOf(req), action: 'web.stage', target: `web_order:${o.id}`, meta: { reference: o.reference, from: o.build_status, to: etapa } }, deps.now())
    }
    setFlash(reply, deps, { type: 'ok', key: 'account.saved' })
    return reply.redirect(`/admin/web/${o.id}`, 303)
  })

  app.post('/admin/web/:id/notas', { preHandler: adminGuard }, async (req, reply) => {
    const o = orderOf((req.params as { id: string }).id)
    if (!o) return reply.callNotFound()
    db.prepare('UPDATE web_orders SET notes = ? WHERE id = ?').run(field(req.body, 'notes').slice(0, 4000), o.id)
    audit(db, { actorId: actorOf(req), action: 'web.notes', target: `web_order:${o.id}`, meta: { reference: o.reference } }, deps.now())
    setFlash(reply, deps, { type: 'ok', key: 'account.saved' })
    return reply.redirect(`/admin/web/${o.id}`, 303)
  })
}
