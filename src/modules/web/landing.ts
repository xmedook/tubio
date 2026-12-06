import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { ASSET_VERSION } from '../../views/layout.ts'
import { money } from '../plans/routes.ts'
import { PACKAGES, WEB_PACKAGES, webOpen, type WebPackage } from './packages.ts'
import { retroLoader, setWebCsp, webPixelHtml } from './pixel.ts'

/**
 * Landing de túbio Web (/web), portada de la maqueta de design (28-nov-2026, shared/proyectos/tubio/design/tubio-web-2026-11-28).
 * El HTML vive en landing.html con marcas {{...}}; los precios salen de packages.ts, así que cambiar un precio es cambiar un solo lugar.
 * El CSS y el JS son estáticos (/_/static/css/web.css, js/web.js): la CSP no admite scripts en línea.
 * Sigue cerrada (404) sin TUBIO_WEB_OPEN=1. Publicada e indexable desde el ok de Alejandro a precios y cuenta Stripe (6-dic-2026, #11803).
 */

const TEMPLATE = readFileSync(new URL('./landing.html', import.meta.url), 'utf8')

/** Texto del resultado del buscador (el JS lo lee del servidor para no duplicar precios). */
const COPY: Record<WebPackage, { t: string; l: string[] }> = {
  landing: { t: 'Una página para vender una sola cosa, con botón a WhatsApp.', l: ['1 página', 'Botón a WhatsApp y formulario', 'SEO básico y estadísticas', 'Dominio y 1 año de alojamiento'] },
  basico: { t: 'Tu negocio presentado en tres páginas claras.', l: ['3 páginas: Inicio, Servicios y Contacto', 'Galería de 12 fotos, mapa y reseñas', 'WhatsApp y formulario', 'Dominio y 1 año de alojamiento'] },
  negocio: { t: 'Un sitio completo, con una ficha por cada servicio o producto.', l: ['Hasta 9 páginas', 'Fichas de servicios y catálogo', 'Preguntas frecuentes y código QR', 'Dominio y 1 año de alojamiento'] },
  tienda: { t: 'El paquete Negocio, con carrito y cobro en línea.', l: ['Todo lo del paquete Negocio', 'Carrito de compra', 'Cobro con tarjeta, OXXO y SPEI', 'Dominio y 1 año de alojamiento'] },
}

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid']
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** Sólo las marcas de campaña se arrastran a la compra (mismas llaves que /web/comprar). */
export function utmQuery(q: Record<string, unknown>): string {
  const p = new URLSearchParams()
  for (const k of UTM_KEYS) {
    const v = q[k]
    if (typeof v === 'string' && v.trim()) p.set(k, v.trim().slice(0, 120))
  }
  return p.toString()
}

export function renderLanding(query: Record<string, unknown>, nonce: string, baseUrl: string): string {
  const qs = utmQuery(query)
  const price = Object.fromEntries(WEB_PACKAGES.map((s) => [s, money('es-MX', PACKAGES[s].amount, 'MXN')])) as Record<WebPackage, string>
  const paquetes = Object.fromEntries(WEB_PACKAGES.map((s) => [s, { n: PACKAGES[s].name, p: price[s], ...COPY[s] }]))
  const vars: Record<string, string> = {
    ...price,
    q: qs ? `&amp;${esc(qs)}` : '',
    q0: qs ? `?${esc(qs)}` : '',
    paquetes_json: esc(JSON.stringify(paquetes)),
  }
  const body = TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '')
  const v = ASSET_VERSION
  return `<!doctype html>
<html lang="es-MX">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="index, follow">
<title>túbio Web · Tu página web, lista en días</title>
<meta name="description" content="Sitios web completos por giro, con precio a la vista y compra en línea. Desde ${price.landing}, IVA incluido.">
<meta name="theme-color" content="#d6f23a">
<link rel="canonical" href="${esc(baseUrl)}/web">
<link rel="icon" href="/_/static/img/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/_/fonts/bricolage-grotesque-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/_/fonts/figtree-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/_/static/css/web.css?v=${v}">
${retroLoader(nonce).value}
</head>
<body>
${body}
<script src="/_/static/js/web.js?v=${v}" nonce="${esc(nonce)}" defer></script>
${webPixelHtml(nonce).value}
</body>
</html>`
}

export function registerWebLanding(app: FastifyInstance): void {
  app.get('/web', async (req, reply) => {
    if (!webOpen()) return reply.callNotFound()
    reply.header('Cache-Control', 'private, no-store')
    setWebCsp(req, reply, { retro: true, demoFrame: true })
    return reply.code(200).type('text/html; charset=utf-8').send(renderLanding(req.query as Record<string, unknown>, req.ctx.nonce, req.ctx.baseUrl))
  })
}
