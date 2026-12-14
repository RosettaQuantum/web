-- La ficha viva (14-dic-2026): una página PRIVADA por empresa del CRM de Rosetta, en /f/<llave>.
-- Dos capas: la medición de Rosetta, SELLADA (`grafica` + su sha256 en `sello`; nadie la edita, una
-- medición nueva es una fila nueva), y la capa de la empresa (qué ven sus compradores, sus respuestas
-- y sus pedidos de medición), que sí se edita.
--
-- La CARGA no vive en este repo (es público y cada fila nombra a una empresa): la escribe la máquina
-- del CRM (Propuestas/crm/maquina/publicar_ficha_viva.py) directo en D1. Las llaves son 128 bits al
-- azar generados allá; nunca se derivan del nombre, así que no se adivinan.
--
-- Lo lee y escribe lib/ficha-viva.mjs. Aplicar (misma base para producción y preview):
--   npx wrangler d1 execute rosettaq-ledger --remote --file db/ficha-viva.schema.sql
CREATE TABLE IF NOT EXISTS ficha_viva (
  llave            TEXT PRIMARY KEY CHECK (length(llave) = 32 AND llave NOT GLOB '*[^0-9a-f]*'),
  llave_comprador  TEXT NOT NULL UNIQUE CHECK (length(llave_comprador) = 32 AND llave_comprador NOT GLOB '*[^0-9a-f]*'),
  carpeta          TEXT NOT NULL,            -- la carpeta del CRM (p. ej. 31-…), para cruzar con el envío
  empresa          TEXT NOT NULL,
  idioma           TEXT NOT NULL CHECK (idioma IN ('en', 'es')),
  grafica          TEXT NOT NULL,            -- GRAFICA.json tal cual, byte a byte
  sello            TEXT NOT NULL CHECK (length(sello) = 64),   -- sha256 de `grafica`; el Worker lo recalcula al servir
  titular          TEXT,                     -- JSON {en, es} o NULL
  fecha            TEXT NOT NULL,            -- JSON {en, es}: la fecha de la medición, ya escrita en cada idioma
  creada_utc       TEXT NOT NULL,
  activa           INTEGER NOT NULL DEFAULT 1 CHECK (activa IN (0, 1)),
  vistas           INTEGER NOT NULL DEFAULT 0,
  primera_vista_utc TEXT,
  ultima_vista_utc  TEXT,
  vistas_comprador INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ficha_viva_capa (
  llave            TEXT PRIMARY KEY REFERENCES ficha_viva(llave),
  capa             TEXT NOT NULL,            -- JSON {sel, ans, st}, validado por lib/ficha-viva.mjs
  ediciones        INTEGER NOT NULL DEFAULT 1,
  actualizada_utc  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ficha_viva_pedido (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  llave            TEXT NOT NULL REFERENCES ficha_viva(llave),
  texto            TEXT NOT NULL CHECK (length(texto) BETWEEN 1 AND 2000),
  creado_utc       TEXT NOT NULL,
  avisado          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ficha_viva_pedido_llave ON ficha_viva_pedido(llave);
