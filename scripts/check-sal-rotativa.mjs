#!/usr/bin/env node
/**
 * LA SAL DEL HASH DE IP TIENE QUE ROTAR CADA DÍA, EN LOS DOS ESCRITORES.
 *
 * EL DEFECTO REAL (encontrado el 18-nov-2026, medido y cerrado el 2-dic-2026). `lib/medicion-agentes.mjs`
 * hasheaba `sha256(sal | ip)` con la sal CRUDA del secreto `MEDICION_SAL_IP`, que es fija y no cambia
 * nunca. Un hash de IP con sal constante no es un contador: es un identificador permanente por persona,
 * estable a través de toda la tabla `mediciones_agentes` y de todo el tiempo, y permite reconstruir el
 * historial completo de un visitante. Medido en producción el 2-dic-2026: 394 filas, 25 hashes distintos,
 * y UN hash con 297 filas sobre 225 dominios en 4 días.
 *
 * QUÉ SE MIDE, Y POR QUÉ ASÍ. No se compara contra una fórmula copiada en este archivo: se le pide a la
 * función REAL su hash y se comprueba (a) que NO es el de la semilla cruda —el defecto— y (b) que SÍ es
 * el de `salDelDia(semilla, dia) | ip`. Es el molde del caso 4c de check-q-endpoints.mjs, el guardia que
 * ya protegía al embudo de /es/q cuando el otro escritor estaba roto. Si alguien quita el día, (a) falla:
 * el guardia cierra la puerta en vez de avisar.
 *
 * Y el día tiene que ser el del `medido_utc` de la propia fila, no «ahora»: con `new Date()` adentro, una
 * medición de las 23:59 queda con el hash del día siguiente, y el día de la fila ya no agrupa lo que debe.
 *
 * PRECISIÓN SOBRE COBERTURA. Cada aserción de aquí es un defecto de verdad; ninguna es de estilo. Un falso
 * positivo retiene trabajo bueno, que es peor que dejar pasar un caso.
 *
 * PUNTO CIEGO DECLARADO. Esto no mira las filas YA escritas: las de antes del 2-dic-2026 llevan el hash
 * de sal fija y no se pueden recalcular, porque la IP nunca se guardó. Qué hacer con ellas es una decisión
 * de Nicholas, no de este guardia.
 *
 *   node scripts/check-sal-rotativa.mjs             (sin red, sin base, sin secretos)
 */
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

// lib/medicion-agentes.mjs arrastra lib/informe-envivo.mjs, que importa "cloudflare:sockets" y no carga en
// Node a secas. Aquí no se abre ningún socket: sólo se le pide el hash a hashIp. El mismo truco que usa
// scripts/check-medicion-agentes.mjs; sin él habría que copiar la fórmula, y una copia no prueba nada.
registerHooks({ resolve: (esp, ctx, sig) => esp === "cloudflare:sockets"
  ? { url: "data:text/javascript,export function connect(){throw new Error('sin sockets en el guardia')}", shortCircuit: true } : sig(esp, ctx) });

const A = await import("../lib/medicion-agentes.mjs");
const Q = await import("../lib/q-eventos.mjs");
const N = await import("../public/js/qex-nucleo.mjs");
const { diaDe, salDelDia } = await import("../lib/sal-del-dia.mjs");

export const CONSUMIDOR = {
  quien: "quien despliega el Worker",
  hace: "no despliega: la tabla mediciones_agentes (o q_events) volvería a escribir un ip_hash con sal fija, que es un identificador permanente por persona y deja rearmar el historial de un visitante",
};

const fallas = [];
const ok = (cond, msg) => { if (!cond) fallas.push(msg); };
const raiz = new URL("../", import.meta.url);
const fuente = (r) => readFileSync(new URL(r, raiz), "utf8");

// ---------------------------------------------------------------- 1 · el predicado, UNA vez
// Las reglas viven en una función que recibe el hasheador, para poder correrla DOS veces: contra la
// función real (tiene que pasar) y contra la fórmula de antes del 2-dic-2026 (tiene que gritar). Un
// guardia que sólo se ejerce contra el código bueno no demuestra que rechace el malo: se da la razón solo.
const SAL = "semilla-de-prueba";
const IP = "203.0.113.77";
const DIA = "2026-11-12";
const OTRO = "2026-11-13";
const MARCA = `${DIA}T23:59:59.900Z`;          // las 23:59:59.9: con «ahora» el hash se iría al día siguiente
const conSalFija = await N.sha256Hex(`${SAL}|${IP}`);

async function reglas(hashIp) {
  const malas = [];
  const di = (c, m) => { if (!c) malas.push(m); };
  const vivo = await hashIp(IP, SAL, MARCA);
  // EL DEFECTO: el hash de la semilla CRUDA. Si esto casa, la sal no rota.
  di(vivo !== conSalFija,
    "hashea con la semilla CRUDA: la sal no rota, y el ip_hash es un identificador permanente por persona");
  // LA FORMA CORRECTA: el día DENTRO de la sal, igual que el embudo de /es/q.
  di(vivo === await N.sha256Hex(`${salDelDia(SAL, DIA)}|${IP}`),
    `no usó salDelDia(semilla, día): dio ${vivo}`);
  // Dos días distintos NO se agrupan; dos marcas del mismo día SÍ (si no, tampoco se puede contar «cuántos»).
  di(vivo !== await hashIp(IP, SAL, `${OTRO}T00:00:00.000Z`), "dos días distintos dieron el MISMO hash: el día no entra");
  di(vivo === await hashIp(IP, SAL, `${DIA}T00:00:00.001Z`), "dos marcas del mismo día dieron hashes distintos");
  // Sin semilla: null, nunca una sal por defecto —una sal por defecto es la sal fija de vuelta—.
  di(await hashIp(IP, null, MARCA) === null, "sin semilla devolvió algo: cayó a una sal por defecto");
  di(await hashIp(IP, "", MARCA) === null, "con semilla vacía devolvió algo: cayó a una sal por defecto");
  di(await hashIp(null, SAL, MARCA) === null, "sin IP devolvió algo");
  // El largo: el CHECK de la tabla sólo acepta 64 hex o NULL. Otro largo revienta recién en D1.
  di(/^[0-9a-f]{64}$/.test(String(vivo)), `el ip_hash tiene que ser 64 hex por el CHECK de la tabla y fue ${vivo}`);
  di(!String(vivo).includes(IP), "la IP cruda quedó dentro del ip_hash");
  return malas;
}

// la función REAL de lib/medicion-agentes.mjs
for (const m of await reglas(A.hashIp)) fallas.push(`hashIp: ${m}`);

// LA MUTACIÓN: la fórmula tal como estaba antes del 2-dic-2026, con la sal cruda y sin día. El guardia
// tiene que rechazarla, y además por la razón correcta: la primera regla, la de la semilla cruda.
{
  const comoAntes = async (ip, sal) => (!ip || !sal ? null : N.sha256Hex(`${sal}|${ip}`));
  const grita = await reglas(comoAntes);
  if (!grita.length) fallas.push("MUTACIÓN NO DETECTADA: la fórmula de sal fija pasa este guardia entero. El guardia es decorativo.");
  else if (!grita.some((m) => m.includes("semilla CRUDA"))) fallas.push(`la fórmula de sal fija se rechaza por otra razón (${grita[0]}): la regla del defecto real no es la que la caza`);
}

// ---------------------------------------------------------------- 1 bis · el contrato de salDelDia
// Directo, no a través de hashIp. Una mutación que hacía caer salDelDia a la semilla CRUDA cuando falta
// el día pasó muda por hashIp, porque hashIp siempre le pasa un día: el defecto no era ALCANZABLE desde
// ahí, y un mutante que no entra parece un guardia mudo. Es una pistola cargada igual —el próximo que
// llame `salDelDia(semilla)` con el día en null se lleva la sal fija—, así que se exige aquí.
ok(salDelDia(SAL, DIA) === `${SAL}:${DIA}`, `salDelDia no concatena semilla:día, dio ${salDelDia(SAL, DIA)}`);
for (const sinDia of [null, "", 0])
  ok(salDelDia(SAL, sinDia) === null,
    `salDelDia(semilla, ${JSON.stringify(sinDia)}) devolvió ${JSON.stringify(salDelDia(SAL, sinDia))} en vez de null: un día falsy cae a la semilla CRUDA, que es la sal fija de vuelta`);
// Sin el argumento (undefined) el día por defecto es HOY, no la semilla pelada. Lo escribo porque mi
// primera versión lo esperaba null y estaba equivocada: `salDelDia(semilla)` es una llamada legítima y
// rechazarla sería un falso positivo, que retiene trabajo bueno.
ok(salDelDia(SAL) === `${SAL}:${diaDe()}`, `salDelDia(semilla) sin día dio ${JSON.stringify(salDelDia(SAL))} en vez de la sal de hoy`);
ok(salDelDia(SAL) !== SAL, "salDelDia(semilla) sin día devolvió la semilla PELADA: es la sal fija");
ok(salDelDia(null, DIA) === null, "salDelDia sin semilla devolvió algo");
ok(salDelDia("", DIA) === null, "salDelDia con semilla vacía devolvió algo");
// diaDe: el día de la marca de la fila, y nunca una marca entera (una sal por milisegundo no agrupa nada).
ok(diaDe("2026-11-12T23:59:59.900Z") === "2026-11-12", `diaDe no recorta al día, dio ${diaDe("2026-11-12T23:59:59.900Z")}`);
ok(/^\d{4}-\d{2}-\d{2}$/.test(diaDe()), `diaDe() sin argumento no dio un día, dio ${diaDe()}`);

// ---------------------------------------------------------------- 2 · el sitio de la llamada
// hashIp puede estar perfecta y el llamador pasarle «ahora». Se exige que le pase el medido_utc de la fila.
{
  const t = fuente("lib/medicion-agentes.mjs");
  const llamada = /ip_hash:\s*await hashIp\(([^)]*)\)/.exec(t)?.[1] ?? "";
  ok(/medido_utc/.test(llamada),
    `el llamador no le pasa el día de la fila a hashIp (${llamada || "no se encontró la llamada"}): con «ahora» una medición de las 23:59 queda con el hash del día siguiente`);
  ok(!/new Date\(\)/.test(llamada), `el llamador le pasa un new Date() a hashIp (${llamada}) en vez del medido_utc de la fila`);
}

// ---------------------------------------------------------------- 3 · el embudo de /es/q
// La otra tabla que hashea una IP. Su ruta completa la ejerce check-q-endpoints (caso 4c); aquí sólo se
// exige que la función tampoco acepte la semilla cruda como sal.
{
  const delEmbudo = await Q.ipHash(IP, salDelDia(SAL, DIA));
  const deLaMedicion = await A.hashIp(IP, SAL, MARCA);
  ok(delEmbudo !== await Q.ipHash(IP, SAL), "el embudo hashea igual con la semilla cruda que con la sal del día");
  ok(/^[0-9a-f]{16}$/.test(String(delEmbudo)), `el ip_hash del embudo tiene que ser 16 hex y fue ${delEmbudo}`);
  // Y las dos tablas NO se pueden cruzar: misma entropía, derivaciones distintas.
  ok(!String(deLaMedicion).startsWith(String(delEmbudo)), "el hash del embudo es prefijo del de la medición: las dos tablas se derivan igual y se pueden cruzar");
}

// ---------------------------------------------------------------- 4 · una sola copia de la derivación
// Un contrato en dos artefactos cambia en dos pasos, y el segundo es el que no se da. Los dos escritores
// derivan la sal del MISMO módulo; ninguno la vuelve a escribir en línea.
for (const f of ["lib/medicion-agentes.mjs", "lib/q-eventos.mjs"]) {
  const t = fuente(f);
  ok(/from "\.\/sal-del-dia\.mjs"/.test(t), `${f} ya no importa lib/sal-del-dia.mjs: la derivación de la sal volvió a tener dos copias`);
  const sinImport = t.replace(/^.*sal-del-dia\.mjs.*$/gm, "");
  // IMPORTAR NO ES USAR. Una mutación dejó el import en su sitio y cambió la llamada por `semilla || null`:
  // pasó muda. Se exige la llamada, no la línea del import.
  ok(/\bsalDelDia\(/.test(sinImport), `${f} importa salDelDia y no la llama: la sal de ese escritor se deriva en otra parte`);
  ok(!/`\$\{\s*(semilla|sal)\s*\}:\$\{\s*dia\s*\}`/.test(sinImport), `${f} volvió a derivar la sal del día en línea en vez de usar salDelDia`);
}

if (fallas.length) {
  console.error("check-sal-rotativa: FALLA\n  " + fallas.join("\n  "));
  process.exit(1);
}
console.log("check-sal-rotativa: ok (el día entra a la sal en los dos escritores, el día es el de la fila, sin semilla no se escribe, 64 y 16 hex, una sola derivación, y la fórmula de sal fija grita)");
