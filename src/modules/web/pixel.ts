import type { FastifyReply, FastifyRequest } from 'fastify'
import { PANEL_CSP } from '../../app.ts'
import { html, type SafeHtml } from '../../lib/html.ts'
import { ASSET_VERSION } from '../../views/layout.ts'
import { PIXEL_ORIGINS, validPixelId } from '../marketing/pixels.ts'

/**
 * Píxel de Meta de túbio Web (dataset «cheapweb.mx» del Business de cheapweb, conectado a la cuenta
 * nexodigital.mx ADS el 29-nov-2026). Sólo carga si el visitante acepta (cookie tb_px=1, misma barra y
 * mismo public/js/pixels.js que las ligas). Eventos: PageView en /web, InitiateCheckout en /web/comprar
 * y Purchase en /web/gracias cuando el pedido ya está pagado (eventID = referencia, para deduplicar
 * con la API de conversiones cuando se conecte). TUBIO_WEB_META_PIXEL='' lo apaga.
 */

export const WEB_META_PIXEL_DEFAULT = '1697785934976216'

export function webMetaPixel(): string | null {
  const id = (process.env.TUBIO_WEB_META_PIXEL ?? WEB_META_PIXEL_DEFAULT).trim()
  return id && validPixelId('meta', id) ? id : null
}

export type WebPixelEvent = { e: 'InitiateCheckout' | 'Purchase'; value?: number; currency?: string; id?: string; content?: string }

/** CSP de las páginas de /web: la del panel + los orígenes de Meta (y Stripe en form-action si hace falta). */
/** Widget de Retro (retro.nexodigital.mx, proyecto «túbio Web»): sólo se activa con #rv=… o sesión de Retro. */
export const RETRO_ORIGIN = 'https://retro-api.nexodigital.mx'
export const RETRO_PROJECT = 'pk_vI7C8tzWdUno5o5w'

export function retroLoader(nonce: string): SafeHtml {
  return html`<script async src="${RETRO_ORIGIN}/w/loader.js" data-retro-loader data-project="${RETRO_PROJECT}" nonce="${nonce}"></script>`
}

/** Demos reales de cheapweb.mx que se muestran dentro del teléfono del hero (su .htaccess admite a tubio.link en /demos/). */
export const DEMO_FRAME_ORIGIN = 'https://www.cheapweb.mx'

export function webCsp(nonce: string, opts: { stripeForm?: boolean; retro?: boolean; demoFrame?: boolean } = {}): string {
  let csp = PANEL_CSP.replace('{n}', nonce)
  if (opts.demoFrame) csp = csp.replace("frame-src 'self'", `frame-src 'self' ${DEMO_FRAME_ORIGIN}`)
  if (opts.stripeForm) csp = csp.replace("form-action 'self'", "form-action 'self' https://checkout.stripe.com")
  if (opts.retro) {
    csp = csp
      .replace("script-src 'self'", `script-src 'self' ${RETRO_ORIGIN}`)
      .replace("img-src 'self' data: blob:", `img-src 'self' data: blob: ${RETRO_ORIGIN}`)
      .replace("connect-src 'self'", `connect-src 'self' ${RETRO_ORIGIN}`)
  }
  if (!webMetaPixel()) return csp
  const m = PIXEL_ORIGINS.meta
  return csp
    .replace("script-src 'self'", `script-src 'self' ${m.script.join(' ')}`)
    .replace("img-src 'self' data: blob:", `img-src 'self' data: blob: ${m.other.join(' ')}`)
    .replace("connect-src 'self'", `connect-src 'self' ${m.other.join(' ')}`)
}

export function setWebCsp(req: FastifyRequest, reply: FastifyReply, opts: { stripeForm?: boolean; retro?: boolean; demoFrame?: boolean } = {}): void {
  reply.header('Content-Security-Policy', webCsp(req.ctx?.nonce ?? '', opts))
}

/** Marcado del píxel + barra de consentimiento. Vacío si el píxel está apagado. */
export function webPixelHtml(nonce: string, events: WebPixelEvent[] = []): SafeHtml {
  const id = webMetaPixel()
  if (!id) return html``
  return html`<div id="tb-px" data-px="${JSON.stringify([{ k: 'meta', id }])}" data-ev="${JSON.stringify(events)}" hidden></div>
<div class="px-bar" hidden role="dialog" aria-label="Medición"><p>Usamos el píxel de Meta para medir nuestros anuncios. <a href="/privacy">Aviso de privacidad</a></p>
<div><button type="button" class="btn" data-px-no>No, gracias</button><button type="button" class="btn btn-primary-px" data-px-yes>Aceptar</button></div></div>
<script type="module" src="/_/static/js/pixels.js?v=${ASSET_VERSION}" nonce="${nonce}"></script>`
}
