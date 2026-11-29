# túbio por MCP (Claude, ChatGPT, Cursor…)

Conecta tu cuenta a un asistente de IA **sin pegar llaves**: agregas la dirección, inicias sesión en túbio y aceptas.
Disponible en el plan **Negocio** (igual que la API). Se activa con `TUBIO_MCP_OPEN=1` en el `.env`.

**Dirección del servidor:** `https://tubio.link/mcp` (Streamable HTTP, sin estado).

## Conectar
- **Claude** (claude.ai, escritorio o móvil): Ajustes → Conectores → Agregar conector personalizado → pega la dirección.
- **ChatGPT**: sólo planes Business, Enterprise y Edu (lectura y escritura) y Pro (sólo lectura); Free y Plus no permiten conectores personalizados. Configuración → Apps → Crear → pega la dirección, OAuth.
- **Codex** (probado con un cliente real): `codex mcp add tubio --url https://tubio.link/mcp` y `codex mcp login tubio`.
- **Claude Code**: `claude mcp add --transport http tubio https://tubio.link/mcp`, y `/mcp` para iniciar sesión.
- **Cursor, VS Code, Inspector**: URL del servidor y login OAuth del propio cliente.

Al conectar se abre una pantalla de túbio que muestra a qué dirección se entrega el acceso. Aprueba sólo si tú iniciaste la conexión.
Revocas en **Cuenta → API → Apps conectadas**. Los clientes que no soportan OAuth pueden usar una llave de API (`Authorization: Bearer tb_…`).

## Herramientas
Lectura: `get_account`, `list_links`, `get_link`, `get_link_stats`, `bio_block_types`, `list_bio_blocks`, `list_projects`, `list_collected_data`, `render_qr`.
Escritura: `create_link`, `update_link`, `delete_link`*, `add_bio_block`, `delete_bio_block`*. (*destructivas, marcadas `destructiveHint`.)
Cada una llama a la API REST v1 con tu credencial, así que plan, límites y validaciones son los mismos.

## Seguridad
- OAuth 2.1: registro dinámico de clientes públicos (RFC 7591), código + **PKCE S256 obligatorio**, URIs de retorno exactas (https, http en localhost o esquema de app), un solo uso por código.
- Token de acceso de 1 h; refresh de 60 días con **rotación**; reusar un refresh viejo revoca toda la autorización.
- Alcances `read` y `write`: con sólo `read`, las herramientas de escritura y los POST/PATCH/DELETE de la API REST se rechazan.
- Todo secreto se guarda como sha256. Las llamadas desde navegadores sólo se aceptan desde orígenes de Claude, ChatGPT, Perplexity, localhost y los de `TUBIO_MCP_ORIGINS`.
- Ojo: títulos, textos y datos recopilados son contenido de terceros que el asistente leerá; un texto malicioso podría intentar manipularlo. Por eso las herramientas de borrado piden confirmación en las instrucciones del servidor.

## Metadatos
`/.well-known/oauth-protected-resource` (RFC 9728) · `/.well-known/oauth-authorization-server` (RFC 8414) · `/oauth/register` · `/oauth/authorize` · `/oauth/token` · `/oauth/revoke`.
