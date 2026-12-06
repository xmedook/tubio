/**
 * Catálogo de túbio Web. Precios en centavos MXN, IVA incluido.
 * Spec: 2026-11-28-cheapweb-tubio-web.md.
 * Precios aprobados por Alejandro el 6-dic-2026 (#11803) y cobro con la cuenta de Stripe de koode (modo live en prod).
 */
export const WEB_PACKAGES = ['landing', 'basico', 'negocio', 'tienda'] as const
export type WebPackage = (typeof WEB_PACKAGES)[number]

export type WebPackageInfo = {
  slug: WebPackage
  name: string
  amount: number
  pages: string
  summary: string
  includes: string[]
}

export const PACKAGES: Record<WebPackage, WebPackageInfo> = {
  landing: {
    slug: 'landing',
    name: 'Landing',
    amount: 149_000,
    pages: '1 página',
    summary: 'Una página que explica qué haces y lleva a WhatsApp.',
    includes: ['1 página con tus secciones', 'Botón a WhatsApp', 'Dominio .link o el tuyo', 'Lista en 7 días hábiles'],
  },
  basico: {
    slug: 'basico',
    name: 'Básico',
    amount: 349_000,
    pages: '3 páginas',
    summary: 'Sitio corto para que te encuentren y te escriban.',
    includes: ['3 páginas: Inicio, Servicios y Contacto', 'Formulario y WhatsApp', 'SEO básico y Google Maps', 'Lista en 7 días hábiles'],
  },
  negocio: {
    slug: 'negocio',
    name: 'Negocio',
    amount: 599_000,
    pages: 'hasta 9 páginas',
    summary: 'Sitio completo con servicios, galería y blog.',
    includes: ['Hasta 9 páginas', 'Servicios, galería y blog', 'SEO por página y analítica', 'Lista en 7 días hábiles'],
  },
  tienda: {
    slug: 'tienda',
    name: 'Tienda',
    amount: 1_199_000,
    pages: 'tienda en línea',
    summary: 'Catálogo con carrito y cobro en línea.',
    includes: ['Hasta 30 productos cargados', 'Carrito y pago con tarjeta', 'Envíos y avisos de pedido', 'Lista en 7 días hábiles'],
  },
}

export const isWebPackage = (s: unknown): s is WebPackage => typeof s === 'string' && (WEB_PACKAGES as readonly string[]).includes(s)

/** La bandera cierra todo /web (páginas y compra). El webhook sigue atendiendo pedidos ya creados. */
export const webOpen = () => process.env.TUBIO_WEB_OPEN === '1'
