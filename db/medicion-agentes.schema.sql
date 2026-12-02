-- Quién mide por API o MCP (12-nov-2026). Una fila por medición de POST /v1/medicion o de la
-- herramienta MCP medir_exposicion_pqc. La escribe lib/medicion-agentes.mjs con RETURNING; si la
-- escritura falla, la medición responde igual.
--
-- Nunca la IP cruda: ip_hash = SHA-256(sal_del_dia | ip), donde sal_del_dia = «secreto:AAAA-MM-DD»
-- (secreto MEDICION_SAL_IP, día del medido_utc de la fila; lib/sal-del-dia.mjs). Sin el secreto,
-- ip_hash queda NULL. LA SAL ROTA CADA DÍA (2-dic-2026): con la sal cruda del secreto, que es fija,
-- el hash era un identificador permanente por persona y permitía rearmar el historial de un
-- visitante. Con el día adentro, dos mediciones del mismo día se agrupan y dos de días distintos no.
-- LAS 394 FILAS VIEJAS: la columna se VACIÓ el 2-dic-2026 (OK de Nicholas), porque sus hashes eran de
-- sal fija y no se podían recalcular —la IP nunca se guardó—. Nadie lee ip_hash de esta tabla, así que
-- no se perdió ninguna métrica; las filas no se tocaron, sólo esta columna. Los hashes quedaron en
-- `Projects/Rosetta Quantum/respaldos/mediciones-agentes-ip_hash-2026-12-02.sql` (fuera del repo), que
-- los repone tal como estaban. El guardia: scripts/check-sal-rotativa.mjs.
-- agente:            el User-Agent HTTP. En MCP también: el servidor es sin estado y el clientInfo
--                    del initialize llega en otra petición que no se guarda.
-- agente_declarado:  lo que el agente dice de sí mismo en el campo opcional `agente`.
-- No se registran los pedidos con dominio o sector inválido ni los rechazados por el límite (429).
--
-- Aplicar (misma base para producción y preview):
--   npx wrangler d1 execute rosettaq-ledger --remote --file db/medicion-agentes.schema.sql
CREATE TABLE IF NOT EXISTS mediciones_agentes (
  id               TEXT PRIMARY KEY,
  medido_utc       TEXT NOT NULL,
  dominio          TEXT NOT NULL,
  sector           TEXT,
  canal            TEXT NOT NULL CHECK (canal IN ('api', 'mcp')),
  agente           TEXT,
  agente_declarado TEXT,
  ip_hash          TEXT CHECK (ip_hash IS NULL OR length(ip_hash) = 64),
  qex              INTEGER,
  ok               INTEGER NOT NULL CHECK (ok IN (0, 1)),
  error            TEXT
);
CREATE INDEX IF NOT EXISTS mediciones_agentes_utc ON mediciones_agentes (medido_utc);
CREATE INDEX IF NOT EXISTS mediciones_agentes_dominio ON mediciones_agentes (dominio);
