#!/usr/bin/env node
/**
 * El QEX que recibe un agente es el mismo que ve la persona en la página, y registrar quién mide
 * nunca tumba la medición (12-nov-2026).
 *
 * POR QUÉ EXISTE. POST /v1/medicion y la herramienta MCP medir_exposicion_pqc ahora devuelven el
 * QEX, que antes sólo calculaba el navegador. El modo de fallo es silencioso: dos caminos que
 * eligen distinto qué nombres sondear, o el servidor que mide sin el registro de certificados, o
 * con otra referencia por sector, dan DOS QEX para el mismo dominio y ninguno parece roto.
 *
 * Se ejerce el código real de lib/medicion-agentes.mjs con los manejadores sustituidos por
 * respuestas REALES grabadas de producción (scripts/fixtures/medicion-agentes/: /api/ct y
 * /api/sondas para un dominio público ajeno, capturadas el 12-nov-2026 con los nombres que la página
 * habría pedido). Comprueba:
 *  1. QEX del servidor = armarFoto con los mismos insumos, siguiendo el orden de la página; y que
 *     el servidor le pidió a las sondas EXACTAMENTE los nombres que pediría la página.
 *     Grito: con otro sector, o con el registro de certificados caído, el comparador lo detecta.
 *  2. La página usa las mismas funciones compartidas (sin copia propia de la regla) y la misma
 *     referencia por sector que importa el servidor.
 *  3. El registro: una fila por medición, sin IP cruda, con canal y agente; una base que falla o
 *     que no confirma la fila no cambia la respuesta; 400 y 429 no escriben.
 *  4. La lista de sectores que anuncian api.js (MCP y OpenAPI) es la de la referencia.
 *  5. (18-nov-2026) EL PAÍS NO SALE PRIMERO DEL TLD. Con el esquema REAL de db/org-ficha.schema.sql en
 *     SQLite: la ficha maestra manda sobre el `pais` declarado, y éste sobre el TLD; lo declarado se dice
 *     en la ficha («país declarado»); un .org con ficha CL se compara con su sector chileno; sin la tabla
 *     (no aplicada) la medición responde igual y cae al declarado y al TLD; un país mal escrito → 400 sin
 *     medir. MUTACIONES: el orden invertido y la lectura sin try/catch → gritan.
 *   node scripts/check-medicion-agentes.mjs
 */
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
// lib/informe-envivo.mjs importa "cloudflare:sockets", que sólo existe en Workers. Aquí no se abre
// ningún socket: los manejadores se sustituyen por respuestas grabadas.
registerHooks({ resolve: (esp, ctx, sig) => esp === "cloudflare:sockets"
  ? { url: "data:text/javascript,export function connect(){throw new Error('sin sockets en el guardia')}", shortCircuit: true } : sig(esp, ctx) });
const A = await import("../lib/medicion-agentes.mjs");
const N = await import("../public/js/qex-nucleo.mjs");

export const CONSUMIDOR = { quien: "sesion web de Rosetta", hace: "corrige lib/medicion-agentes.mjs (o la página) hasta que el QEX de la API vuelva a ser el de la página, antes de desplegar" };

const fallas = [];
const igual = (a, b, q) => { if (JSON.stringify(a) !== JSON.stringify(b)) fallas.push(`${q}: esperaba ${JSON.stringify(b)}, dio ${JSON.stringify(a)}`); };
const raiz = new URL("../", import.meta.url);
const leer = (r) => readFileSync(new URL(r, raiz), "utf8");
const sinComentarios = (t) => t.replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, "").replace(/^\s*\/\/.*$/gm, "").replace(/^\s*\*.*$/gm, "");

// ---------------------------------------------------------------- insumos reales grabados
const DOMINIO = "python.org";
const FX = "scripts/fixtures/medicion-agentes/";
const CT_TEXTO = gunzipSync(readFileSync(new URL(FX + "ct-python.org.json.gz", raiz))).toString("utf8");
const CT = JSON.parse(CT_TEXTO);
const SONDAS = JSON.parse(leer(FX + "sondas-python.org.json"));
// la referencia que pide la página y la que importa el servidor: la vigente (24-nov-2026), generada desde la última edición
const REF = JSON.parse(leer("public/data/qex-referencia-vigente.json"));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

function manejadores({ ctCaido = false, limite = false } = {}) {
  const vistos = { sondas: [] };
  return { vistos, m: {
    ct: async () => ctCaido ? json({ ok: false, error: "el registro público no respondió", intentos: [{ fuente: "crt.sh", ms: 1, error: "crt.sh respondió 502" }] }, 503) : json(CT),
    sondas: async (req) => { const b = await req.json(); vistos.sondas.push(b); return limite ? json({ ok: false, error: "Demasiadas mediciones seguidas. Espera un minuto." }, 429) : json(SONDAS); },
    correo: async () => json({ ok: true, id: "c0ffee" }),
  } };
}
function dbFalsa(modo = "bien") {
  const filas = [];
  return { filas, DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => {
    if (modo === "lanza") throw new Error("D1_ERROR: no such table: mediciones_agentes");
    if (!/^INSERT/.test(sql)) return null;          // la lectura de qready_dominios (nombres enmascarados): no es una fila
    filas.push({ sql, a });
    if (modo === "muda") return null;
    return /RETURNING id/.test(sql) ? { id: a[0] } : null;
  } }) }) } };
}
const IP = "203.0.113.77";
const UA = "agente-de-prueba/1.0";
const medirCon = (entrada, { canal = "api", env = { DB: dbFalsa().DB }, ...op } = {}) => {
  const h = manejadores(op);
  return A.medirParaAgente(env, entrada, { canal, ip: IP, user_agent: UA }, null, h.m).then((r) => ({ r, h }));
};

const pag0 = leer("public/js/medicion-envivo.mjs");
// ---------------------------------------------------------------- 1 · QEX del servidor = página
// Lo que hace la página (public/js/medicion-envivo.mjs), paso por paso, con los mismos insumos.
async function qexDeLaPagina(entradaDominio, vertical, ctResp) {
  const dominio = N.dominioDeEntrada(entradaDominio);
  const ct = ctResp ? await N.ctDesdeServidor(ctResp, 0) : null;
  const mapa = ct ? N.nombresCT(ct.filas, dominio) : null;
  const hosts = mapa ? N.hostsCT(mapa, dominio) : [];
  const { pedidos } = N.nombresASondear(hosts, null);
  const { detalle } = N.armarFoto({ dominio, www: "www." + dominio, vertical, medido: "2026-11-12T00:00:00.000Z", ct, sondas: SONDAS, referencia: REF, origen: "página" });
  return { qex: detalle.q.score, dims: detalle.q.dimensiones, pedidos };
}
// El comparador: qué tiene que coincidir entre el servidor y la página.
function comparar(cuerpo, pagina, vistosSondas) {
  const f = [];
  if (cuerpo.qex?.valor !== pagina.qex) f.push(`QEX del servidor ${cuerpo.qex?.valor} ≠ página ${pagina.qex}`);
  for (const k of Object.keys(N.PESOS))
    if (cuerpo.qex?.dimensiones?.[k]?.valor !== pagina.dims[k]) f.push(`dimensión ${k}: servidor ${cuerpo.qex?.dimensiones?.[k]?.valor} ≠ página ${pagina.dims[k]}`);
  if (JSON.stringify(vistosSondas[0]?.sensibles) !== JSON.stringify(pagina.pedidos)) f.push(`nombres sondeados: servidor ${JSON.stringify(vistosSondas[0]?.sensibles)} ≠ página ${JSON.stringify(pagina.pedidos)}`);
  return f;
}

const pagina = await qexDeLaPagina("https://www." + DOMINIO + "/", "banca", CT);
// el caso tiene que ejercer la regla: con superficie, nombres sensibles y descuento de higiene
igual(pagina.pedidos.length > 0 && pagina.dims.higiene < 70, true, "los insumos grabados ejercen nombres sensibles y descuento de higiene");
// SILENCIO: el camino real, con la entrada escrita como la escribiría una persona
const s1 = await medirCon({ dominio: "https://www." + DOMINIO + "/", sector: "Banca" }, { env: { DB: dbFalsa().DB } });
igual(s1.r.http, 200, "medición con insumos grabados responde 200");
igual(comparar(s1.r.cuerpo, pagina, s1.h.vistos.sondas), [], "silencio: el servidor y la página dan el mismo QEX, dimensiones y nombres");
// AJUSTE 2 (13-nov-2026): python.org no es de Chile (el país de la referencia): no se compara, y se dice.
// La regla del país se ejerce entera en scripts/check-ficha.mjs.
igual([s1.r.cuerpo.sector?.clave, s1.r.cuerpo.sector?.mediana, s1.r.cuerpo.sector?.diferencia_con_mediana, s1.r.cuerpo.sector?.pais_referencia],
  ["banca", REF.verticales.banca.mediana, null, "CL"], "comparación con el sector: la referencia es de Chile y un .org no se compara");
igual(/no se compara/.test(s1.r.cuerpo.sector?.nota || ""), true, "sector.nota dice que no se compara");
igual(s1.r.cuerpo.registro_ct?.fuente, CT.fuente, "declara la fuente del registro usada");
igual(typeof s1.r.cuerpo.siguiente_paso?.texto === "string" && /^https:\/\//.test(s1.r.cuerpo.siguiente_paso.informe_mensual), true, "trae siguiente_paso con sus URLs");
// el enlace al informe del dominio lleva lo que la página sabe leer, ya normalizado
const enlace = new URL(s1.r.cuerpo.siguiente_paso?.informe_dominio || "https://x/");
igual([enlace.pathname, enlace.searchParams.get("dominio"), enlace.searchParams.get("sector")], ["/es/q-ready/medicion/", DOMINIO, "banca"], "informe_dominio abre la página con dominio y sector");
igual(N.dominioDeEntrada(enlace.searchParams.get("dominio")), DOMINIO, "la página normaliza el dominio del enlace igual");
igual(N.dominioDeEntrada('x.cl"><img src=x onerror=alert(1)>'), null, "un parámetro con HTML no es un dominio: no se mide");
if (!/function medirDesdeEnlace[\s\S]*?N\.dominioDeEntrada\(q\.get\("dominio"\)\)[\s\S]*?\$\("mv-dominio"\)\.value = d;/.test(pag0)) fallas.push("la página no lee ?dominio= con la normalización compartida, o no lo pone sólo como valor del campo");
igual(/QEX completo: los calcula la página/.test(JSON.stringify(s1.r.cuerpo)), false, "ya no dice que el QEX lo calcula sólo la página");
// GRITO: otro sector → el comparador lo ve
const s2 = await medirCon({ dominio: DOMINIO, sector: "retail" });
igual(comparar(s2.r.cuerpo, pagina, s2.h.vistos.sondas).length > 0, true, "grito: con otro sector el comparador detecta la diferencia");
// GRITO: el servidor sin registro de certificados → otro QEX, y lo declara
const s3 = await medirCon({ dominio: DOMINIO, sector: "banca" }, { ctCaido: true });
igual(comparar(s3.r.cuerpo, pagina, s3.h.vistos.sondas).length > 0, true, "grito: sin registro de certificados el comparador detecta la diferencia");
igual([s3.r.http, s3.r.cuerpo.registro_ct?.estado], [200, "no_disponible"], "sin registro: mide igual y lo declara");
igual(comparar(s3.r.cuerpo, await qexDeLaPagina(DOMINIO, "banca", null), s3.h.vistos.sondas), [], "sin registro: igual a la página sin superficie");
// sin sector: no inventa un QEX
const s4 = await medirCon({ dominio: DOMINIO });
igual([s4.r.http, s4.r.cuerpo.qex, Array.isArray(s4.r.cuerpo.sectores_validos)], [200, null, true], "sin sector: qex null y la lista de sectores");

// ---------------------------------------------------------------- 2 · la página usa lo mismo
const pag = sinComentarios(leer("public/js/medicion-envivo.mjs"));
for (const f of ["N.dominioDeEntrada(", "N.nombresASondear(", "N.ctDesdeServidor(", "N.armarFoto("])
  if (!pag.includes(f)) fallas.push(`la página ya no usa ${f}…): la regla quedó en dos lugares`);
const copiaPropia = (t) => /\.slice\(0,\s*15\)|CLASES_SENSIBLES\.includes/.test(t);
if (copiaPropia(pag)) fallas.push("la página volvió a escribir su propia regla de qué se sondea");
igual(copiaPropia("const pedidos = todos.slice(0, 15);"), true, "el detector de copia propia grita con la regla vieja");
const refPagina = /fetch\("\/data\/(qex-referencia-[\w-]+\.json)"\)/.exec(pag)?.[1];
const refServidor = /from "\.\.\/public\/data\/(qex-referencia-[\w-]+\.json)"/.exec(leer("lib/medicion-agentes.mjs"))?.[1];
igual([!!refPagina, refPagina === refServidor], [true, true], `la página (${refPagina}) y el servidor (${refServidor}) usan la misma referencia por sector`);

// ---------------------------------------------------------------- 3 · el registro
const SAL = "sal-de-prueba";
const b1 = dbFalsa();
const r1 = await medirCon({ dominio: DOMINIO, sector: "banca", agente: "mi-agente 2.1" }, { canal: "mcp", env: { DB: b1.DB, MEDICION_SAL_IP: SAL } });
igual(b1.filas.length, 1, "una fila por medición");
// la base confirma la fila con RETURNING: una D1 que no devuelve fila no cuenta como escrita
igual(await A.registrar(dbFalsa().DB, { id: "f1", medido_utc: "t", dominio: DOMINIO, canal: "api", ok: true }), true, "registrar() confirma la fila por RETURNING");
const a = b1.filas[0]?.a || [];
const col = (n) => a[["id", "medido_utc", "dominio", "sector", "canal", "agente", "agente_declarado", "ip_hash", "qex", "ok", "error"].indexOf(n)];
igual([col("dominio"), col("sector"), col("canal"), col("agente"), col("agente_declarado"), col("qex"), col("ok")],
  [DOMINIO, "banca", "mcp", UA, "mi-agente 2.1", r1.r.cuerpo.qex.valor, 1], "la fila trae dominio, sector, canal, agente y qex");
igual(a.some((x) => String(x).includes(IP)), false, "la IP cruda no llega a la base");
// 2-dic-2026: esta linea exigia `SHA-256(SAL|IP)` con la sal CRUDA, o sea BENDECIA el defecto. La sal
// rota por dia, y el dia es el del medido_utc de la fila que se acaba de escribir (no "ahora").
const salDia = `${SAL}:${String(col("medido_utc")).slice(0, 10)}`;
igual(col("ip_hash"), await N.sha256Hex(`${salDia}|${IP}`), "ip_hash = SHA-256 con la sal del dia de la fila");
igual(col("ip_hash") === await N.sha256Hex(`${SAL}|${IP}`), false, "ip_hash se calculo con la sal CRUDA: es un identificador permanente por persona");
const b0 = dbFalsa();
await medirCon({ dominio: DOMINIO, sector: "banca" }, { env: { DB: b0.DB } });
igual(b0.filas[0]?.a[7], null, "sin sal configurada: ip_hash null, nunca la IP");
const errores = [];
const errorOriginal = console.error;
console.error = (...x) => errores.push(x.join(" "));
for (const modo of ["lanza", "muda"]) {
  const b = dbFalsa(modo);
  const r = await medirCon({ dominio: DOMINIO, sector: "banca" }, { env: { DB: b.DB } });
  igual([r.r.http, r.r.cuerpo.qex?.valor], [200, pagina.qex], `base que ${modo === "lanza" ? "falla" : "no confirma la fila"}: la medición responde igual`);
}
const sinBase = await medirCon({ dominio: DOMINIO, sector: "banca" }, { env: {} });
igual(sinBase.r.http, 200, "sin binding DB: la medición responde igual");
igual(await A.registrar(dbFalsa("muda").DB, { id: "x" }).catch(() => "lanzó"), false, "registrar() sin RETURNING devuelve false, no true");
console.error = errorOriginal;
const deRegistro = errores.filter((e) => !/^(dominioVerificado|org_ficha):/.test(e) && /mediciones_agentes/.test(e));   // org_ficha (18-nov): una lectura, no una escritura
igual(deRegistro.length, 4, `cada escritura fallida queda en consola (${deRegistro.length} de 4)`);
igual(errores.filter((e) => !deRegistro.includes(e)).every((e) => /^(dominioVerificado|org_ficha):/.test(e)), true, "las únicas otras quejas son la lectura de la verificación, que falla cerrado, y la de la ficha maestra, que cae al TLD");
const b4 = dbFalsa();
const r4 = await medirCon({ dominio: "esto no es un dominio", sector: "banca" }, { env: { DB: b4.DB } });
const r5 = await medirCon({ dominio: DOMINIO, sector: "astrología" }, { env: { DB: b4.DB } });
const r6 = await medirCon({ dominio: DOMINIO, sector: "banca" }, { env: { DB: b4.DB }, limite: true });
igual([r4.r.http, r5.r.http, r6.r.http, b4.filas.length], [400, 400, 429, 0], "dominio inválido, sector inválido y 429 no escriben");
igual(r4.h.vistos.sondas.length + r5.h.vistos.sondas.length, 0, "una entrada inválida no mide nada");

// ---------------------------------------------------------------- 4 · los sectores anunciados
const api = leer("api.js");
const listas = [...api.matchAll(/(?:sector para el QEX y la comparación|Sector key for the QEX): ([a-z_, ]+)"/g)].map((m) => m[1].split(", ").sort());
igual(listas.length, 2, "api.js anuncia los sectores en MCP y en OpenAPI");
for (const l of listas) igual(l, Object.keys(REF.verticales).sort(), "los sectores anunciados son los de la referencia");

// ---------------------------------------------------------------- 5 · el país: ficha maestra → declarado → TLD
{
  const { d1EnMemoria } = await import("./lib/d1-memoria.mjs");
  const { conMutante } = await import("./lib/mutar.mjs");
  const Fi = await import("../public/js/ficha.mjs");
  const ESQ = ["db/medicion-agentes.schema.sql", "db/qready-verificado.schema.sql"].map((r) => new URL(r, raiz));
  const conTabla = () => { const db = d1EnMemoria(...ESQ, new URL("db/org-ficha.schema.sql", raiz));
    db.sqlite.prepare("INSERT INTO org_ficha (dominio, pais, sector, fuente, actualizado) VALUES (?, 'CL', 'banca', 'prueba', '2026-11-18')").run(DOMINIO); return db; };
  const pais = (r) => [r.r.http, r.r.cuerpo.pais?.codigo ?? null, r.r.cuerpo.pais?.fuente ?? null, r.r.cuerpo.sector?.diferencia_con_mediana != null];
  const cab = (r) => (r.r.cuerpo.presentacion?.markdown || "").split("\n")[1] || "";
  const silencio = console.error; console.error = () => {};
  const conFicha = await medirCon({ dominio: DOMINIO, sector: "banca", pais: "PY" }, { env: { DB: conTabla() } });
  const declarado = await medirCon({ dominio: DOMINIO, sector: "banca", pais: "cl" }, { env: { DB: d1EnMemoria(...ESQ, new URL("db/org-ficha.schema.sql", raiz)) } });
  const sinTabla = await medirCon({ dominio: DOMINIO, sector: "banca", pais: "CL" }, { env: { DB: d1EnMemoria(...ESQ) } });
  const nada = await medirCon({ dominio: DOMINIO, sector: "banca" }, { env: { DB: d1EnMemoria(...ESQ) } });
  const malo = await medirCon({ dominio: DOMINIO, sector: "banca", pais: "Chile" }, { env: { DB: d1EnMemoria(...ESQ) } });
  console.error = silencio;
  igual(pais(conFicha), [200, "CL", "ficha", true], "con ficha maestra: CL desde la ficha aunque se declare PY, y un .org se compara con su sector chileno");
  igual(/ · Chile · /.test(cab(conFicha)) && !/declarado/.test(cab(conFicha)), true, "la ficha de la ficha maestra dice «Chile», sin «país declarado»");
  igual(pais(declarado), [200, "CL", "declarado", true], "sin fila en la ficha maestra: el país declarado (normalizado a CL)");
  igual(/ · Chile \(país declarado\) · /.test(cab(declarado)), true, "lo declarado se dice en el encabezado de la ficha");
  igual(pais(sinTabla), [200, "CL", "declarado", true], "la tabla no existe (esquema sin aplicar): la medición responde igual y cae al declarado");
  igual(pais(nada), [200, null, null, false], "sin ficha ni declarado, un .org no dice país: no se compara (el TLD, como antes)");
  igual([malo.r.http, malo.h.vistos.sondas.length], [400, 0], "un país mal escrito (Chile) → 400, sin medir");
  igual([Fi.resolverPais("x.com", { maestra: "CL", declarado: "PY" }), Fi.resolverPais("x.com", { declarado: "py" }), Fi.resolverPais("x.cl"), Fi.resolverPais("x.com", { maestra: "chile" })],
    [{ codigo: "CL", fuente: "ficha" }, { codigo: "PY", fuente: "declarado" }, { codigo: "CL", fuente: "tld" }, { codigo: null, fuente: null }], "resolverPais: ficha → declarado → TLD; basura no es país");
  await conMutante(new URL("public/js/ficha.mjs", raiz), "  const m = codigoPais(maestra);\n  if (m) return { codigo: m, fuente: \"ficha\" };\n", "",
    async (M) => igual(M.resolverPais("x.com", { maestra: "CL", declarado: "PY" }).codigo !== "CL", true, "MUTACIÓN: sin la ficha maestra primero → manda lo declarado (grita)"));
  const OF = await import("../lib/org-ficha.mjs");
  igual(await OF.fichaMaestra(d1EnMemoria(...ESQ), DOMINIO).catch(() => "lanzó"), null, "la lectura sin la tabla devuelve null (no lanza)");
  await conMutante(new URL("lib/org-ficha.mjs", raiz), "  } catch (e) {\n", "  } catch (e) { throw e;\n", async (M) => {
    igual(await M.fichaMaestra(d1EnMemoria(...ESQ), DOMINIO).catch(() => "lanzó"), "lanzó", "MUTACIÓN: sin atrapar el error, una tabla que no existe tumba la lectura (el guardia lo ve)");
  });
}

if (fallas.length) { console.error("check-medicion-agentes: FALLA\n  " + fallas.join("\n  ")); process.exit(1); }
console.log(`check-medicion-agentes: ok (QEX ${pagina.qex} = página con insumos grabados, gritos de sector y de registro caído, registro sin IP cruda y que no tumba la medición, país ficha → declarado → TLD)`);
