-- túbio Web (28-nov-2026, master #8392, Plane TBW-18/19): pedidos de sitio hecho por nosotros, pagados con Stripe.
-- Un pedido no necesita cuenta de túbio: el cliente compra con su correo y el equipo arma el sitio.
CREATE TABLE web_orders (
  id               INTEGER PRIMARY KEY,
  reference        TEXT    NOT NULL UNIQUE,
  package          TEXT    NOT NULL CHECK (package IN ('landing', 'basico', 'negocio', 'tienda')),
  amount           INTEGER NOT NULL,            -- centavos, IVA incluido
  currency         TEXT    NOT NULL DEFAULT 'MXN',
  email            TEXT    NOT NULL,
  name             TEXT    NOT NULL DEFAULT '',
  business         TEXT    NOT NULL DEFAULT '',
  giro             TEXT    NOT NULL DEFAULT '',
  whatsapp         TEXT    NOT NULL DEFAULT '',
  utm              TEXT    NOT NULL DEFAULT '{}', -- JSON
  status           TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refunded', 'cancelled')),
  build_status     TEXT    NOT NULL DEFAULT 'nuevo' CHECK (build_status IN ('nuevo', 'materiales', 'en_armado', 'v1_enviada', 'ajustes', 'publicado')),
  stripe_session   TEXT,
  payment_intent   TEXT,
  ticket           TEXT,
  brief            TEXT    NOT NULL DEFAULT '{}', -- JSON del formulario de arranque
  brief_at         INTEGER,
  notes            TEXT    NOT NULL DEFAULT '',
  created_at       INTEGER NOT NULL,
  paid_at          INTEGER
);
CREATE INDEX web_orders_status ON web_orders (status, created_at);
CREATE INDEX web_orders_email ON web_orders (email);
