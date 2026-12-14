#!/usr/bin/env node
/**
 * La ficha viva (lib/ficha-viva.mjs) contra una D1 en memoria con el esquema REAL (db/ficha-viva.schema.sql).
 *
 * Cada regla tiene un caso que grita y uno que calla:
 *  - una llave inexistente, mal formada o apagada da el MISMO 404 que no existir (no es un oráculo);
 *  - el sello se recalcula al servir: un carácter cambiado en `grafica` y la página no sale;
 *  - la vista del comprador NO trae lo que la empresa no eligió (se busca el texto no elegido en el HTML);
 *  - los POST exigen JSON y Origin del sitio; la capa mal formada no se guarda;
 *  - un pedido se guarda aunque el correo falle, y `avisado` lo dice;
 *  - una revisión nuestra (cabecera x-rq-interno) y un HEAD no cuentan como visita;
 *  - un nombre de empresa con </script> no rompe la página.
 *
 * QUÉ NO CUBRE: el JavaScript de la página (corre en el navegador; se mira con Chrome contra el Worker
 * local o el vivo), el correo real (cloudflare:email sólo existe en Workers) y el guardia de marca
 * (vive en Projects/Rosetta Quantum/marca/guardia_marca.py y lo corre la máquina del CRM sobre la página viva).
 *
 * Los datos son un ejemplo inventado: el repo es público y no nombra a ninguna empresa del CRM.
 */
export const CONSUMIDOR = {
  quien: "sesion que despliega la web (y la del CRM de Rosetta, dueña de la ficha viva)",
  hace: "no despliega hasta que la ficha viva vuelve a negar lo que debe negar: llaves ajenas, sello tocado, lo no elegido al comprador",
};
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { d1EnMemoria } from "./lib/d1-memoria.mjs";
import { crearFichaViva, sha256hex, construirAviso } from "../lib/ficha-viva.mjs";

const raiz = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plantilla = readFileSync(resolve(raiz, "lib/ficha-viva.plantilla.html"), "utf8");
let pasan = 0, fallan = 0;
const ok = (nombre, cond, detalle = "") => {
  if (cond) { pasan++; console.log("  ok   ", nombre); } else { fallan++; console.log("  FALLA", nombre, detalle); }
};

const L1 = "a".repeat(32), C1 = "b".repeat(32), L2 = "c".repeat(32), C2 = "d".repeat(32), L3 = "e".repeat(32), C3 = "f".repeat(32);
const bi = (en, es) => ({ en, es });
const G = {
  empresa: "Ejemplo </script><script>alert(1)</script> SA",
  titulo: bi("Title", "Título"), bajada: bi("Sub", "Bajada"),
  cifras: [
    { etiqueta: bi("CIFRA-ELEGIDA", "CIFRA-ELEGIDA"), condicion: bi("c", "c"), publicado: 3, recalculado: 3, unidad: "", veredicto: "confirmado" },
    { etiqueta: bi("CIFRA-NO-ELEGIDA", "CIFRA-NO-ELEGIDA"), condicion: bi("c", "c"), publicado: 750, recalculado: null, unidad: "", veredicto: "no comprobado" },
  ],
  puntos: [
    { id: "B1", nombre: bi("PUNTO-ELEGIDO", "PUNTO-ELEGIDO"), motivo: bi("m", "m"), veredicto: "calza" },
    { id: "B2", nombre: bi("PUNTO-NO-ELEGIDO", "PUNTO-NO-ELEGIDO"), motivo: bi("m", "m"), veredicto: "no comprobado" },
  ],
  limite: bi("l", "l"), medicion: { pregunta: bi("q", "q"), les_queda: bi("k", "k") }, preguntas: [],
};
const grafica = JSON.stringify(G);
const sello = await sha256hex(grafica);
const fecha = JSON.stringify(bi("14 December 2026", "14 de diciembre de 2026"));

const db = d1EnMemoria(resolve(raiz, "db/ficha-viva.schema.sql"));
const alta = (llave, comprador, g, s, activa = 1) => db.sqlite.prepare(
  "INSERT INTO ficha_viva (llave, llave_comprador, carpeta, empresa, idioma, grafica, sello, titular, fecha, creada_utc, activa) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
).run(llave, comprador, "99-ejemplo", G.empresa, "en", g, s, null, fecha, "2026-12-14T00:00:00Z", activa);
alta(L1, C1, grafica, sello);
alta(L2, C2, grafica.replace("CIFRA-ELEGIDA", "CIFRA-ELEGIDB"), sello);   // manipulada después de sellar
alta(L3, C3, grafica, sello, 0);                                          // apagada

const avisos = [];
let correoFalla = false;
const manejar = crearFichaViva(plantilla, { enviarAviso: async (env, a) => { if (correoFalla) throw new Error("sin correo"); avisos.push(a); } });
const env = { DB: db };
const pedir = async (ruta, init = {}) => {
  const req = new Request("https://rosettaquantum.com" + ruta, init);
  return manejar(req, env, new URL(req.url), null);
};
const fila = (ll) => db.sqlite.prepare("SELECT * FROM ficha_viva WHERE llave = ?").get(ll);
const post = (ruta, cuerpo, extra = {}) => pedir(ruta, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo) });

console.log("1. La ficha de la empresa");
let r = await pedir(`/f/${L1}`);
let html = await r.text();
ok("200 con una llave válida", r.status === 200, r.status);
ok("no se cachea ni se indexa", r.headers.get("cache-control") === "private, no-store" && /noindex/.test(r.headers.get("x-robots-tag")) && r.headers.get("referrer-policy") === "no-referrer");
ok("trae la medición completa", html.includes("CIFRA-NO-ELEGIDA") && html.includes("PUNTO-NO-ELEGIDO"));
ok("trae la llave de comprador para copiarla", html.includes(`/v/${C1}`));
ok("no queda ninguna marca sin reemplazar", !/\/\*(DATOS|CFG|CAPA)\*\/null|\{\{EMPRESA\}\}/.test(html));
ok("un </script> del nombre no cierra el script", !html.includes("</script><script>alert(1)"));
ok("la visita cuenta", fila(L1).vistas === 1 && fila(L1).primera_vista_utc);
await pedir(`/f/${L1}`, { headers: { "x-rq-interno": "1" } });
await pedir(`/f/${L1}`, { method: "HEAD" });
ok("una revisión nuestra y un HEAD no cuentan", fila(L1).vistas === 1, fila(L1).vistas);

console.log("2. El mismo 404 para todo lo que no es una ficha activa");
const cuerpos = [];
for (const ruta of [`/f/${"0".repeat(32)}`, "/f/no-es-llave", `/f/${L3}`, `/v/${C3}`, `/v/${L1}`]) {
  const x = await pedir(ruta);
  cuerpos.push(`${x.status}|${await x.text()}`);
}
ok("inexistente, mal formada, apagada y llave cruzada: idénticas", new Set(cuerpos).size === 1 && cuerpos[0].startsWith("404|"), cuerpos.join(" / "));
ok("una ruta ajena no es suya (devuelve null)", (await pedir("/blog")) === null);

console.log("3. El sello se recalcula al servir");
r = await pedir(`/f/${L2}`);
ok("una medición tocada después de sellar no sale", r.status === 500, r.status);
r = await pedir(`/v/${C2}`);
ok("tampoco en la vista del comprador", r.status === 500, r.status);

console.log("4. La vista del comprador");
r = await pedir(`/v/${C1}`);
html = await r.text();
ok("200", r.status === 200, r.status);
ok("sin capa guardada muestra lo que calza o está confirmado", html.includes("CIFRA-ELEGIDA") && html.includes("PUNTO-ELEGIDO"));
ok("lo no elegido NO viaja en la página", !html.includes("CIFRA-NO-ELEGIDA") && !html.includes("PUNTO-NO-ELEGIDO"));
ok("no trae la llave de edición", !html.includes(L1));
ok("dice cuántos resultados hay en total", html.includes('"_total":4'));
ok("cuenta la visita del comprador", fila(L1).vistas_comprador === 1);

console.log("5. Guardar la capa");
ok("sin JSON: 415", (await pedir(`/api/f/${L1}/capa`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status === 415);
ok("desde otro sitio: 403", (await post(`/api/f/${L1}/capa`, { sel: {} }, { origin: "https://otro.example" })).status === 403);
ok("capa mal formada: 400", (await post(`/api/f/${L1}/capa`, { sel: { c0: "si" } })).status === 400);
ok("estado inventado: 400", (await post(`/api/f/${L1}/capa`, { st: { 0: "borrar" } })).status === 400);
ok("GET a la API: 405", (await pedir(`/api/f/${L1}/capa`)).status === 405);
ok("llave apagada: 404", (await post(`/api/f/${L3}/capa`, { sel: {} })).status === 404);
r = await post(`/api/f/${L1}/capa`, { sel: { c0: false, c1: true, B1: true, B2: false }, ans: { 0: "Nuestra respuesta" }, st: { 0: "ans" } }, { origin: "https://rosettaquantum.com" });
ok("capa válida: 200", r.status === 200, r.status);
html = await (await pedir(`/f/${L1}`, { headers: { "x-rq-interno": "1" } })).text();
ok("la ficha la vuelve a traer", html.includes("Nuestra respuesta"));
html = await (await pedir(`/v/${C1}`)).text();
ok("el comprador ve la elección nueva", html.includes("CIFRA-NO-ELEGIDA") && !html.includes("CIFRA-ELEGIDA\""));
ok("y no ve las respuestas internas", !html.includes("Nuestra respuesta"));
await post(`/api/f/${L1}/capa`, { sel: { c0: true } });
ok("cada edición se cuenta", db.sqlite.prepare("SELECT ediciones FROM ficha_viva_capa WHERE llave = ?").get(L1).ediciones === 2);

console.log("6. Pedidos de medición");
ok("vacío: 400", (await post(`/api/f/${L1}/pedido`, { texto: "  " })).status === 400);
r = await post(`/api/f/${L1}/pedido`, { texto: "Midan la latencia" });
ok("válido: 200 y avisa", r.status === 200 && avisos.length === 1 && avisos[0].texto === "Midan la latencia");
ok("queda avisado = 1", db.sqlite.prepare("SELECT avisado FROM ficha_viva_pedido ORDER BY id DESC").get().avisado === 1);
correoFalla = true;
r = await post(`/api/f/${L1}/pedido`, { texto: "Otro pedido" });
ok("si el correo falla, el pedido igual queda", r.status === 200 && db.sqlite.prepare("SELECT COUNT(*) n FROM ficha_viva_pedido").get().n === 2);
ok("y avisado = 0 lo dice", db.sqlite.prepare("SELECT avisado FROM ficha_viva_pedido ORDER BY id DESC").get().avisado === 0);
html = await (await pedir(`/f/${L1}`, { headers: { "x-rq-interno": "1" } })).text();
ok("la ficha muestra los pedidos", html.includes("Midan la latencia") && html.includes("Otro pedido"));
ok("el aviso no deja inyectar cabeceras", !/\r\nBcc:/i.test(construirAviso({ empresa: "X\r\nBcc: a@b.c", carpeta: "", texto: "", id: 1, cuando: "" }).split("\r\n\r\n")[0]));

ok("el aviso lleva Message-ID (sin él send_email lo rechaza)", /\r\nMessage-ID: <[^>\s]+@rosettaquantum\.com>\r\n/.test(construirAviso({ empresa: "X", carpeta: "", texto: "", id: 7, cuando: "" })));

console.log("7. La plantilla");
for (const m of ["/*DATOS*/null", "/*CFG*/null", "/*CAPA*/null"]) ok(`una sola ${m}`, plantilla.split(m).length === 2);
ok("la hoja del sitio, no un logo embebido", plantilla.includes('src="/rosetta-mark.svg"') && !plantilla.includes("data:image"));
ok("la vista del comprador esconde con display:none, no con hidden (que el CSS pisa)", !/s\.hidden = true/.test(plantilla) && /#copy, #pie"\)\) s\.style\.display = "none"/.test(plantilla));
ok("nada de la maqueta", !/maqueta|mock-up|localStorage\.getItem\(KEY\)\b/i.test(plantilla));

console.log(`\n${pasan} pasan, ${fallan} fallan`);
if (fallan) process.exit(1);
