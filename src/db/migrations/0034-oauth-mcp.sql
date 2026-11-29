-- túbio MCP (29-nov-2026, Alejandro #8437): OAuth 2.1 para que Claude, ChatGPT y otros clientes MCP
-- se conecten con el login de túbio, sin pegar tokens. Todo lo secreto se guarda como sha256.
CREATE TABLE oauth_clients (
  id            INTEGER PRIMARY KEY,
  client_id     TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  redirect_uris TEXT    NOT NULL,           -- JSON, coincidencia exacta
  created_at    INTEGER NOT NULL
);
CREATE TABLE oauth_codes (
  id             INTEGER PRIMARY KEY,
  code_hash      TEXT    NOT NULL UNIQUE,
  client_id      TEXT    NOT NULL,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT    NOT NULL,
  code_challenge TEXT    NOT NULL,          -- PKCE S256, obligatorio
  scope          TEXT    NOT NULL,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);
CREATE TABLE oauth_tokens (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id       TEXT    NOT NULL,
  family          TEXT    NOT NULL,         -- una autorización = una familia; reuso de un refresh viejo la revoca
  access_prefix   TEXT    NOT NULL UNIQUE,
  access_hash     TEXT    NOT NULL,
  access_expires  INTEGER NOT NULL,
  refresh_prefix  TEXT    NOT NULL UNIQUE,
  refresh_hash    TEXT    NOT NULL,
  refresh_expires INTEGER NOT NULL,
  refresh_used_at INTEGER,                  -- rotado: ya no sirve
  scope           TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  last_used_at    INTEGER,
  revoked_at      INTEGER
);
CREATE INDEX oauth_tokens_user ON oauth_tokens (user_id, revoked_at);
CREATE INDEX oauth_tokens_family ON oauth_tokens (family);
