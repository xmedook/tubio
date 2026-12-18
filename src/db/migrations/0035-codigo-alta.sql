-- Código al registrarse (alianza INTURSPORT, 17-dic-2026, Alejandro #18630): la cuenta guarda con qué código se dio de alta
-- (marca de la alianza para contar altas) y el código se canjea al confirmar el correo, en lugar de la prueba de 14 días.
ALTER TABLE users ADD COLUMN signup_code TEXT;
CREATE INDEX users_signup_code ON users(signup_code) WHERE signup_code IS NOT NULL;
-- INTURSPORT: túbio Pro 90 días (3 meses), usos ilimitados. Vence 12 meses después del lanzamiento de las landings
-- (fecha por decidir): se fija con UPDATE redeem_codes SET expires_at = … cuando Alejandro la decida.
INSERT OR IGNORE INTO redeem_codes (code, plan_id, days, max_uses, expires_at, note, created_at)
  SELECT 'INTURSPORT', id, 90, NULL, NULL, 'Alianza Intursport: Pro 3 meses gratis (deportistas)', 0 FROM plans WHERE slug = 'pro';
