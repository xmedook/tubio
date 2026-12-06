import { createHmac } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { arranqueKey } from '../src/modules/web/arranque.ts'
import { normWhatsapp } from '../src/modules/web/orders.ts'
import { Agent, loginAgent, makeApp, seedUser, type TestApp } from './helpers.ts'

const SECRET = 'whsec_prueba_web'
beforeAll(() => {
  process.env.TUBIO_STRIPE_SECRET_KEY = 'sk_test_x'
  process.env.TUBIO_STRIPE_WEBHOOK_SECRET = SECRET
})
afterAll(() => {
  delete process.env.TUBIO_STRIPE_SECRET_KEY
  delete process.env.TUBIO_STRIPE_WEBHOOK_SECRET
})
afterEach(() => {
  delete process.env.TUBIO_WEB_OPEN
  delete process.env.TUBIO_WEB_META_PIXEL
  delete process.env.TUBIO_ZAMMAD_URL
  delete process.env.TUBIO_ZAMMAD_TOKEN
})

function hook(t: TestApp, ev: unknown) {
  const raw = JSON.stringify(ev)
  const ts = Math.floor(t.clock.now / 1000)
  const sig = createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex')
  return t.app.inject({ method: 'POST', url: '/_/stripe/webhook', payload: raw, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${ts},v1=${sig}` } })
}

type Call = { url: string; body: string }
async function appWithStripe() {
  const calls: Call[] = []
  const t = await makeApp({ fetch: (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body) })
    if (url.includes('/api/v1/tickets')) return new Response(JSON.stringify({ number: '18001' }), { status: 201 })
    return new Response(JSON.stringify({ id: 'cs_test_web', url: 'https://checkout.stripe.com/c/pay/cs_test_web' }), { status: 200 })
  }) as unknown as typeof fetch })
  return { t, calls }
}

const form = { paquete: 'negocio', email: 'Gaby@Example.com', name: 'Gaby', business: 'Miga Panadería', giro: 'panadería', whatsapp: '33 1234 5678', utm_source: 'meta', utm_campaign: 'tubio-web' }

describe('túbio Web: pedidos', () => {
  it('cerrado por bandera: /web y la compra dan 404', async () => {
    const t = await makeApp()
    const v = new Agent(t.app)
    expect((await v.get('/web')).statusCode).toBe(404)
    expect((await v.get('/web/comprar?paquete=landing')).statusCode).toBe(404)
    expect([403, 404]).toContain((await v.post('/web/comprar', form)).statusCode) // CSRF o bandera: nunca crea
    expect(t.deps.db.prepare('SELECT COUNT(*) FROM web_orders').pluck().get()).toBe(0)
  })

  it('normaliza WhatsApp', () => {
    expect(normWhatsapp('33 1234 5678')).toBe('523312345678')
    expect(normWhatsapp('+52 1 33 1234 5678')).toBe('5213312345678')
    expect(normWhatsapp('123')).toBe('')
  })

  it('valida el formulario sin crear pedido', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const { t, calls } = await appWithStripe()
    const v = new Agent(t.app)
    expect((await v.get('/web')).body).toContain('/web/comprar?paquete=tienda')
    await v.get('/web/comprar?paquete=negocio')
    expect((await v.post('/web/comprar', { ...form, email: 'x' })).statusCode).toBe(422)
    expect((await v.post('/web/comprar', { ...form, whatsapp: '12' })).statusCode).toBe(422)
    expect((await v.post('/web/comprar', { ...form, business: '' })).statusCode).toBe(422)
    expect((await v.post('/web/comprar', { ...form, paquete: 'gratis' })).statusCode).toBe(422)
    expect(calls).toHaveLength(0)
    expect(t.deps.db.prepare('SELECT COUNT(*) FROM web_orders').pluck().get()).toBe(0)
  })

  it('compra: crea pedido, abre Checkout con metadata web; el webhook lo paga una sola vez con correo y ticket', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    process.env.TUBIO_ZAMMAD_URL = 'https://soporte.test'
    process.env.TUBIO_ZAMMAD_TOKEN = 'x'
    const { t, calls } = await appWithStripe()
    const v = new Agent(t.app)
    const buy = await v.get('/web/comprar?paquete=negocio&utm_source=meta')
    // Chrome aplica form-action a la redirección 303: sin Stripe en la lista, el botón no hace nada
    expect(String(buy.headers['content-security-policy'])).toContain("form-action 'self' https://checkout.stripe.com")
    expect(String((await v.get('/web')).headers['content-security-policy'])).toContain("form-action 'self';")
    const res = await v.post('/web/comprar', form)
    expect(res.statusCode).toBe(303)
    expect(res.headers.location).toBe('https://checkout.stripe.com/c/pay/cs_test_web')
    const ord = t.deps.db.prepare('SELECT * FROM web_orders').get() as Record<string, unknown>
    expect(ord).toMatchObject({ package: 'negocio', amount: 599_000, email: 'gaby@example.com', whatsapp: '523312345678', status: 'pending', stripe_session: 'cs_test_web' })
    expect(JSON.parse(String(ord.utm))).toEqual({ utm_source: 'meta', utm_campaign: 'tubio-web' })
    expect(String(ord.reference)).toMatch(/^TW[A-Z0-9]{8}$/)
    const body = new URLSearchParams(calls[0]!.body)
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/checkout/sessions')
    expect(body.get('mode')).toBe('payment')
    expect(body.get('adaptive_pricing[enabled]')).toBe('false')
    expect(body.get('metadata[app]')).toBe('tubio')
    expect(body.get('metadata[kind]')).toBe('web')
    expect(body.get('metadata[order_id]')).toBe(String(ord.id))
    expect(body.get('line_items[0][price_data][unit_amount]')).toBe('599000')
    expect(body.get('line_items[0][price_data][currency]')).toBe('mxn')

    // antes del pago, la página de gracias dice «confirmando» y no muestra datos personales
    const g0 = await v.get(`/web/gracias?ref=${ord.reference}`)
    expect(g0.body).toContain('Estamos confirmando')
    expect(g0.body).not.toContain('gaby@example.com')
    expect((await v.get('/web/gracias?ref=TWNOEXISTE')).statusCode).toBe(404)

    const ev = (amount: number) => ({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_web', metadata: { app: 'tubio', kind: 'web', order_id: String(ord.id) }, payment_status: 'paid', amount_total: amount, currency: 'mxn', payment_intent: 'pi_web_1' } } })
    // monto distinto: no paga
    expect((await hook(t, ev(100))).json()).toEqual({ ok: false })
    expect(t.deps.db.prepare('SELECT status FROM web_orders WHERE id = ?').pluck().get(ord.id)).toBe('pending')
    // pago correcto
    expect((await hook(t, ev(599_000))).json()).toEqual({ ok: true })
    expect(t.deps.db.prepare('SELECT status, payment_intent, ticket FROM web_orders WHERE id = ?').get(ord.id)).toEqual({ status: 'paid', payment_intent: 'pi_web_1', ticket: '18001' })
    const ticket = calls.find((c) => c.url.includes('/api/v1/tickets'))!
    expect(JSON.parse(ticket.body)).toMatchObject({ customer_id: 'guess:gaby@example.com', tags: 'tubio,web,web-negocio' })
    expect(t.mailer.sent).toHaveLength(2)
    expect(t.mailer.sent[0]!.to).toBe('gaby@example.com')
    expect(t.mailer.sent[0]!.subject).toContain(String(ord.reference))
    expect(t.mailer.sent[1]!.to).toBe('hola@tubio.link')
    expect(t.mailer.sent[1]!.replyTo).toBe('gaby@example.com')
    // reintento de Stripe: ni otro correo ni otro ticket
    expect((await hook(t, ev(599_000))).json()).toEqual({ ok: true, noop: true })
    expect(t.mailer.sent).toHaveLength(2)
    expect(calls.filter((c) => c.url.includes('/api/v1/tickets'))).toHaveLength(1)
    expect((await v.get(`/web/gracias?ref=${ord.reference}`)).body).toContain('Recibimos tu pago')
  })

  it('el webhook de planes sigue igual: un pedido web no toca payments', async () => {
    const { t } = await appWithStripe()
    expect((await hook(t, { type: 'checkout.session.completed', data: { object: { metadata: { app: 'tubio', kind: 'web', order_id: '999' }, payment_status: 'paid', amount_total: 1, currency: 'mxn' } } })).json()).toEqual({ ok: true, noop: true })
    expect((await hook(t, { type: 'checkout.session.expired', data: { object: { metadata: { app: 'tubio', kind: 'web', order_id: '1' } } } })).json()).toEqual({ ok: true })
  })

  it('si Stripe falla, el pedido queda cancelado y no se redirige', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const t = await makeApp({ fetch: (async () => new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 })) as unknown as typeof fetch })
    const v = new Agent(t.app)
    await v.get('/web/comprar')
    const res = await v.post('/web/comprar', form)
    expect(res.statusCode).toBe(502)
    expect(t.deps.db.prepare('SELECT status FROM web_orders').pluck().get()).toBe('cancelled')
  })

  it('arranque: liga con llave, sólo pedidos pagados, guarda materiales y avisa al buzón', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const { t } = await appWithStripe()
    const v = new Agent(t.app)
    await v.get('/web/comprar')
    await v.post('/web/comprar', form)
    const ord = t.deps.db.prepare('SELECT id, reference FROM web_orders').get() as { id: number; reference: string }
    const k = arranqueKey(t.deps, ord.reference)
    const url = `/web/arranque?ref=${ord.reference}&k=${k}`
    // sin pagar: 404 aun con llave buena
    expect((await v.get(url)).statusCode).toBe(404)
    await hook(t, { type: 'checkout.session.completed', data: { object: { metadata: { app: 'tubio', kind: 'web', order_id: String(ord.id) }, payment_status: 'paid', amount_total: 599_000, currency: 'mxn' } } })
    // la liga del correo de pago es la del formulario
    expect(t.mailer.sent[0]!.text).toContain(`/web/arranque?ref=${ord.reference}&k=${k}`)
    // llave mala o de otro pedido: 404
    expect((await v.get(`/web/arranque?ref=${ord.reference}&k=${'0'.repeat(32)}`)).statusCode).toBe(404)
    expect((await v.get(`/web/arranque?ref=TWAAAAAAAA&k=${k}`)).statusCode).toBe(404)
    const g = await v.get(url)
    expect(g.statusCode).toBe(200)
    expect(g.headers['referrer-policy']).toBe('no-referrer')
    expect(g.body).toContain('Miga Panadería')
    // descripción corta: no guarda
    expect((await v.post(url, { about: 'pan' })).statusCode).toBe(422)
    const before = t.mailer.sent.length
    const ok = await v.post(url, { about: 'Panadería artesanal de masa madre en Guadalajara para familias.', services: 'Pan\nPasteles', photos: 'https://drive.google.com/x' })
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toContain('Guardamos tus materiales')
    const row = t.deps.db.prepare('SELECT build_status, brief FROM web_orders WHERE id = ?').get(ord.id) as { build_status: string; brief: string }
    expect(row.build_status).toBe('materiales')
    expect(JSON.parse(row.brief)).toMatchObject({ services: 'Pan\nPasteles', photos: 'https://drive.google.com/x' })
    const m = t.mailer.sent.at(-1)!
    expect(t.mailer.sent.length).toBe(before + 1)
    expect(m.to).toBe('hola@tubio.link')
    expect(m.replyTo).toBe('gaby@example.com')
    expect(m.subject).toContain('materiales recibidos')
    // ya en armado: no se edita
    t.deps.db.prepare("UPDATE web_orders SET build_status = 'en_armado' WHERE id = ?").run(ord.id)
    expect((await v.post(url, { about: 'Otra descripción suficientemente larga del negocio.' })).statusCode).toBe(409)
    expect((await v.get(url)).body).toContain('Ya estamos armando')
  })
})

describe('túbio Web: panel admin (TBW-20)', () => {
  async function seeded() {
    const t = await makeApp()
    await seedUser(t, 'admin@example.com', 'contrasena-segura', 'admin')
    await seedUser(t, 'ana@example.com')
    const db = t.deps.db
    db.prepare("INSERT INTO web_orders (reference, package, amount, email, business, status, paid_at, created_at, brief, brief_at) VALUES ('TWAAAAAAAA','negocio',599000,'g@example.com','Miga','paid',1,1,'{\"about\":\"Hacemos pan <b>rico</b>\"}',2)").run()
    db.prepare("INSERT INTO web_orders (reference, package, amount, email, business, status, created_at) VALUES ('TWBBBBBBBB','landing',149000,'p@example.com','Pendiente','pending',1)").run()
    return { t, id: db.prepare("SELECT id FROM web_orders WHERE reference = 'TWAAAAAAAA'").pluck().get() as number }
  }

  it('sólo admin: anónimo y usuario normal no entran', async () => {
    const { t, id } = await seeded()
    expect([302, 303, 401, 403, 404]).toContain((await new Agent(t.app).get('/admin/web')).statusCode)
    const u = await loginAgent(t)
    expect([403, 404]).toContain((await u.get('/admin/web')).statusCode)
    expect([403, 404]).toContain((await u.get(`/admin/web/${id}`)).statusCode)
  })

  it('lista sólo pagados, detalle escapa el brief, cambia etapa y guarda notas', async () => {
    const { t, id } = await seeded()
    const adm = await loginAgent(t, 'admin@example.com')
    const list = await adm.get('/admin/web')
    expect(list.body).toContain('TWAAAAAAAA')
    expect(list.body).not.toContain('TWBBBBBBBB')
    expect((await adm.get('/admin/web?todos=1')).body).toContain('TWBBBBBBBB')
    const det = await adm.get(`/admin/web/${id}`)
    expect(det.body).toContain('Hacemos pan &lt;b&gt;rico&lt;/b&gt;')
    expect(det.body).not.toContain('<b>rico</b>')
    expect((await adm.post(`/admin/web/${id}/etapa`, { etapa: 'en_armado' })).statusCode).toBe(303)
    expect((await adm.post(`/admin/web/${id}/notas`, { notes: 'Pedir logo' })).statusCode).toBe(303)
    const row = t.deps.db.prepare('SELECT build_status, notes FROM web_orders WHERE id = ?').get(id) as { build_status: string; notes: string }
    expect(row).toEqual({ build_status: 'en_armado', notes: 'Pedir logo' })
    expect((await adm.post(`/admin/web/${id}/etapa`, { etapa: 'inventada' })).statusCode).toBe(422)
    expect(t.deps.db.prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'web.stage'").pluck().get()).toBe(1)
  })
})

describe('túbio Web: landing /web (TBW-21)', () => {
  it('abierta: precios desde packages.ts, enlaces de compra con utm, sin scripts en línea', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const t = await makeApp()
    const r = await new Agent(t.app).get('/web?utm_source=meta&utm_campaign=tubio-web&x=1')
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/html')
    expect(r.body).toContain('Desde $1,490')
    expect(r.body).toContain('$11,990')
    expect(r.body).toContain('href="/web/comprar?paquete=negocio&amp;utm_source=meta&amp;utm_campaign=tubio-web"')
    expect(r.body).not.toContain('x=1')
    expect(r.body).not.toMatch(/\{\{\w+\}\}/)
    expect(r.body).not.toContain('MAQUETA')
    expect(r.body).toContain('content="index, follow"')
    expect(r.body).not.toContain('noindex')
    expect(r.body.match(/<script\b[^>]*>/g)).toEqual([expect.stringContaining('src="https://retro-api.nexodigital.mx/w/loader.js" data-retro-loader data-project="pk_vI7C8tzWdUno5o5w"'), expect.stringContaining('src="/_/static/js/web.js'), expect.stringContaining('src="/_/static/js/pixels.js')])
    expect(String(r.headers['content-security-policy'])).toMatch(/connect-src 'self'[^;]* https:\/\/retro-api\.nexodigital\.mx/)
    expect(r.headers['content-security-policy']).toContain("script-src 'self'")
    const data = /data-paquetes='([^']+)'/.exec(r.body)?.[1] ?? ''
    expect(JSON.parse(data.replace(/&quot;/g, '"')).tienda.p).toBe('$11,990')
  })

  it('píxel de Meta: con consentimiento, CSP con Meta, InitiateCheckout en compra y Purchase sólo pagado', async () => {
    process.env.TUBIO_WEB_OPEN = '1'
    const { t } = await appWithStripe()
    const v = new Agent(t.app)
    const land = await v.get('/web')
    expect(land.body).toContain('data-px="[{&quot;k&quot;:&quot;meta&quot;,&quot;id&quot;:&quot;1697785934976216&quot;}]"')
    expect(land.body).toContain('class="px-bar" hidden')
    const csp = String(land.headers['content-security-policy'])
    expect(csp).toContain('script-src \'self\' https://connect.facebook.net')
    expect(csp).toContain('connect-src \'self\' https://www.facebook.com')
    expect(csp).toContain("form-action 'self';")
    const buy = await v.get('/web/comprar?paquete=negocio')
    expect(String(buy.headers['content-security-policy'])).toContain("form-action 'self' https://checkout.stripe.com")
    expect(buy.body).toContain('&quot;e&quot;:&quot;InitiateCheckout&quot;,&quot;value&quot;:5990')
    await v.post('/web/comprar', form)
    const ord = t.deps.db.prepare('SELECT * FROM web_orders').get() as { id: number; reference: string }
    expect((await v.get(`/web/gracias?ref=${ord.reference}`)).body).not.toContain('Purchase')
    t.deps.db.prepare("UPDATE web_orders SET status = 'paid' WHERE id = ?").run(ord.id)
    const g = (await v.get(`/web/gracias?ref=${ord.reference}`)).body
    expect(g).toContain(`&quot;e&quot;:&quot;Purchase&quot;,&quot;value&quot;:5990,&quot;currency&quot;:&quot;MXN&quot;,&quot;id&quot;:&quot;${ord.reference}&quot;`)
    // apagado: sin marcado ni orígenes de Meta
    process.env.TUBIO_WEB_META_PIXEL = ''
    const off = await v.get('/web')
    expect(off.body).not.toContain('tb-px')
    expect(String(off.headers['content-security-policy'])).not.toContain('facebook')
  })

  it('el CSS y el JS estáticos se sirven', async () => {
    const t = await makeApp()
    const v = new Agent(t.app)
    expect((await v.get('/_/static/css/web.css')).statusCode).toBe(200)
    expect((await v.get('/_/static/js/web.js')).statusCode).toBe(200)
  })
})
