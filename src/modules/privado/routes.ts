import type { FastifyInstance, FastifyReply } from 'fastify'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AppDeps } from '../../app.ts'

/**
 * Páginas privadas servidas desde el disco del servidor, fuera de git:
 *   <dataDir>/privado/<código>/index.html, media/*, regalo.json ({"url": "https://…"}, opcional)
 * La ruta es /_/r/<código>/ y el código es aleatorio (10 caracteres). Pensado para contenido personal
 * (fotos de menores, regalos): noindex, sin caché, sin referer, sin vista previa para bots al compartir,
 * sin listado de carpeta y fuera del sitemap (no vive en la base de datos).
 * Se publica copiando la carpeta en el servidor; el código de esta ruta no conoce ningún contenido.
 * Modo «tarjeta» (config.json {"modo":"tarjeta"}): para tarjetas que se mandan a clientes (no contenido personal).
 * Conserva su <title>, permite su script en línea, Google Fonts e imágenes data:. Lo demás (noindex, sin caché,
 * sin referer, sin og:, página neutra para lectores de vista previa) es igual.
 */

const CODE = /^[a-z0-9]{10}$/
const FILE = /^[a-z0-9][a-z0-9-]{0,60}\.(jpg|jpeg|png|webp|svg|mp4|webm|woff2)$/
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', woff2: 'font/woff2',
}
/** Lectores de vista previa de redes y mensajería: reciben una página neutra, sin nombre ni foto */
const PREVIEW_BOT =
  /facebookexternalhit|facebookcatalog|meta-externalagent|whatsapp|telegrambot|twitterbot|slackbot|slack-imgproxy|discordbot|linkedinbot|skypeuripreview|applebot|pinterest|redditbot|embedly|vkshare|viber|line-poker|snapchat|iframely|googlebot|bingbot|duckduckbot|yandex|baiduspider|petalbot|ahrefsbot|semrushbot|gptbot|claudebot|ccbot|bytespider|amazonbot|perplexitybot|preview|crawler|spider|bot\b/i

const PAGE_CSP =
  "default-src 'none'; img-src 'self'; media-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const CARD_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; font-src 'self' https://fonts.gstatic.com; style-src 'unsafe-inline' https://fonts.googleapis.com; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const NEUTRAL = '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow,noarchive,noimageindex"><title>Para ti</title></head><body></body></html>'

function privateHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('CDN-Cache-Control', 'no-store')
  reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive, noimageindex, nosnippet')
  reply.header('Referrer-Policy', 'no-referrer')
  reply.header('X-Frame-Options', 'DENY')
}

function notFound(reply: FastifyReply) {
  privateHeaders(reply)
  return reply.code(404).type('text/plain; charset=utf-8').send('Not found')
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export function registerPrivado(app: FastifyInstance, deps: AppDeps): void {
  const base = join(deps.config.dataDir, 'privado')
  const dir = (code: string) => (CODE.test(code) ? join(base, code) : '')
  const isBot = (ua: unknown) => typeof ua === 'string' && PREVIEW_BOT.test(ua)
  const cardConfig = (d: string): { titulo?: string; descripcion?: string; imagen?: string } | null => {
    try {
      const c = JSON.parse(readFileSync(join(d, 'config.json'), 'utf8')) as Record<string, unknown>
      if (c.modo !== 'tarjeta') return null
      const s = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined)
      const img = s(c.imagen, 70)
      return { titulo: s(c.titulo, 120), descripcion: s(c.descripcion, 200), imagen: img && FILE.test(img) ? img : undefined }
    } catch {
      return null
    }
  }
  const isCard = (d: string) => cardConfig(d) !== null
  /** Etiquetas de vista previa de una tarjeta (título, descripción e imagen elegidos en config.json) */
  const cardMeta = (code: string, c: { titulo?: string; descripcion?: string; imagen?: string }) => {
    const t = esc(c.titulo || 'Para ti')
    const img = c.imagen ? `https://tubio.link/_/r/${code}/media/${c.imagen}` : ''
    return `<meta property="og:type" content="website"><meta property="og:title" content="${t}">${c.descripcion ? `<meta property="og:description" content="${esc(c.descripcion)}">` : ''}${img ? `<meta property="og:image" content="${img}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">` : ''}`
  }
  /** Lo que reciben los lectores de vista previa: solo las etiquetas, sin el contenido de la tarjeta */
  const cardPreview = (code: string, c: { titulo?: string; descripcion?: string; imagen?: string }) =>
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow,noarchive,noimageindex"><title>${esc(c.titulo || 'Para ti')}</title>${cardMeta(code, c)}</head><body></body></html>`

  app.get<{ Params: { code: string } }>('/_/r/:code', async (req, reply) => {
    const d = dir(req.params.code)
    if (!d || !existsSync(join(d, 'index.html'))) return notFound(reply)
    privateHeaders(reply)
    return reply.redirect(`/_/r/${req.params.code}/`, 301)
  })

  app.get<{ Params: { code: string } }>('/_/r/:code/', async (req, reply) => {
    const d = dir(req.params.code)
    const f = d && join(d, 'index.html')
    if (!f || !existsSync(f)) return notFound(reply)
    privateHeaders(reply)
    const cc = cardConfig(d)
    const card = cc !== null
    reply.header('Content-Security-Policy', card ? CARD_CSP : PAGE_CSP)
    if (isBot(req.headers['user-agent'])) return reply.type('text/html; charset=utf-8').send(cc ? cardPreview(req.params.code, cc) : NEUTRAL)
    let html = readFileSync(f, 'utf8')
      .replaceAll('{{REGALO}}', 'regalo')
      .replace(/<a\b([^>]*)href="regalo"([^>]*)>/gi, (_m, x: string, y: string) => `<a${x.replace(/\srel="[^"]*"/i, '')}href="regalo"${y.replace(/\srel="[^"]*"/i, '')} rel="nofollow noreferrer noopener">`)
    if (!card) html = html.replace(/<title>[\s\S]*?<\/title>/i, '<title>Para ti</title>')
    html = html
      .replace(/<meta[^>]+property="og:[^>]*>/gi, '')
      .replace(/<meta[^>]+name="twitter:[^>]*>/gi, '')
    // WhatsApp Web/escritorio y otras apps arman la vista previa con un agente de navegador normal: la tarjeta lleva sus etiquetas
    if (cc) html = html.replace(/<\/head>/i, `${cardMeta(req.params.code, cc)}</head>`)
    return reply.type('text/html; charset=utf-8').send(html)
  })

  app.get<{ Params: { code: string; file: string } }>('/_/r/:code/media/:file', async (req, reply) => {
    const d = dir(req.params.code)
    const name = req.params.file
    const m = FILE.exec(name)
    // los lectores de vista previa solo ven la imagen de vista previa de una tarjeta, nunca media de páginas personales
    if (!d || !m || (isBot(req.headers['user-agent']) && cardConfig(d)?.imagen !== name)) return notFound(reply)
    const p = join(d, 'media', name)
    if (!existsSync(p) || !statSync(p).isFile()) return notFound(reply)
    privateHeaders(reply)
    reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    if (!isCard(d)) reply.header('Cross-Origin-Resource-Policy', 'same-origin')
    reply.type(TYPES[m[1] as string] as string)
    // sendFile maneja Range (el video en iPhone lo necesita); sin caché del lado de @fastify/static
    return reply.sendFile(name, join(d, 'media'), { cacheControl: false, lastModified: false })
  })

  app.get<{ Params: { code: string } }>('/_/r/:code/regalo', async (req, reply) => {
    const d = dir(req.params.code)
    if (!d || !existsSync(join(d, 'index.html')) || isBot(req.headers['user-agent'])) return notFound(reply)
    privateHeaders(reply)
    // precargas (prefetch/prerender del navegador o de un lector) no reciben la liga: solo un clic real
    const purpose = String(req.headers['sec-purpose'] ?? req.headers.purpose ?? req.headers['x-purpose'] ?? req.headers['x-moz'] ?? '')
    if (/prefetch|prerender|preview/i.test(purpose)) return reply.code(204).send()
    let url = ''
    try {
      const j = JSON.parse(readFileSync(join(d, 'regalo.json'), 'utf8')) as { url?: unknown }
      if (typeof j.url === 'string' && /^https:\/\/[^\s"'<>]+$/.test(j.url)) url = j.url
    } catch {
      url = ''
    }
    if (url) return reply.redirect(url, 302)
    reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
    return reply.type('text/html; charset=utf-8').send(
      `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Para ti</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8f1dc;color:#2b3780;font:400 20px/1.5 system-ui,sans-serif;text-align:center;padding:24px}a{color:inherit}</style></head><body><main><p>${esc('Tu tarjeta estará lista muy pronto.')}</p><p><a href="./">Volver</a></p></main></body></html>`,
    )
  })
}
