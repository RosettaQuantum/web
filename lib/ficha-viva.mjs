/**
 * La ficha viva (14-dic-2026): una página PRIVADA por empresa del CRM, en /f/<llave>, y la vista que esa
 * empresa comparte con sus compradores, en /v/<llave_comprador>. Esquema en db/ficha-viva.schema.sql.
 *
 *   GET  /f/<llave>                la ficha completa: medición sellada + la capa de la empresa
 *   GET  /v/<llave_comprador>      sólo lo que la empresa eligió mostrar (filtrado AQUÍ, no en el navegador)
 *   POST /api/f/<llave>/capa       guarda la capa {sel, ans, st}
 *   POST /api/f/<llave>/pedido     un pedido de medición nueva; avisa a hello@ por correo
 *
 * Decisiones, con su porqué:
 * - La llave ES el permiso: 128 bits al azar que genera la máquina del CRM. Una llave inexistente, mal
 *   formada o de una ficha apagada dan el MISMO 404, para que la ruta no sirva de oráculo.
 * - El sello se RECALCULA al servir: si `grafica` cambió un solo carácter en D1, la página no sale (500)
 *   en vez de mostrar una medición «sellada» que ya no es la sellada. La página promete eso por escrito.
 * - La vista del comprador recibe sólo las filas elegidas. Mandar todo y esconder en el navegador dejaría
 *   lo no elegido a un «ver código fuente» de distancia.
 * - Los POST exigen JSON y, si el navegador manda Origin, que sea el MISMO origen de la página (el sitio, el
 *   preview o el local): un formulario de otro dominio
 *   no puede escribir en la capa de una empresa.
 * - Nada se cachea y nada se indexa: cada respuesta lleva no-store, noindex y no-referrer.
 *
 * La plantilla entra por parámetro (worker.js la importa como Text) para que esto se pruebe en Node:
 * scripts/check-ficha-viva.mjs.
 */

const LLAVE = /^[0-9a-f]{32}$/;
const MAX_CUERPO = 16384;
const MAX_PEDIDOS = 20;
const ESTADOS = new Set(["open", "ans", "meas"]);

const CABECERAS = {
  "cache-control": "private, no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const ahora = () => new Date().toISOString();
const noEncontrada = () => new Response("Not found", { status: 404, headers: { ...CABECERAS, "content-type": "text/plain; charset=utf-8" } });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CABECERAS, "content-type": "application/json; charset=utf-8" } });
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// JSON dentro de <script>: sin «<» literal no hay </script> ni <!-- posibles.
const enScript = (o) => JSON.stringify(o).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

export async function sha256hex(texto) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** La capa que manda el navegador, reducida a lo que se acepta. Devuelve null si no se puede aceptar. */
export function validarCapa(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const out = { sel: {}, ans: {}, st: {} };
  for (const [k, v] of Object.entries(c.sel || {})) {
    if (!/^(c\d{1,2}|[A-Z]{1,2}\d{1,2})$/.test(k) || typeof v !== "boolean") return null;
    out.sel[k] = v;
  }
  for (const [k, v] of Object.entries(c.ans || {})) {
    if (!/^\d{1,2}$/.test(k) || typeof v !== "string" || v.length > 4000) return null;
    out.ans[k] = v;
  }
  for (const [k, v] of Object.entries(c.st || {})) {
    if (!/^\d{1,2}$/.test(k) || !ESTADOS.has(v)) return null;
    out.st[k] = v;
  }
  return out;
}

/** Lo que ve el comprador: sólo las cifras y puntos elegidos, más el total para la línea «no se muestran». */
export function filtrarParaComprador(G, sel) {
  const elegido = (k) => sel && sel[k] === true;
  const total = G.cifras.length + G.puntos.length;
  return {
    empresa: G.empresa,
    cifras: G.cifras.map((c, i) => [c, i]).filter(([, i]) => elegido("c" + i)).map(([c]) => c),
    puntos: G.puntos.filter((p) => elegido(p.id)),
    _total: total,
  };
}

async function leerCuerpo(request) {
  const ct = request.headers.get("content-type") || "";
  if (!ct.toLowerCase().startsWith("application/json")) return { error: 415 };
  const origen = request.headers.get("origin");
  if (origen && origen !== new URL(request.url).origin) return { error: 403 };
  const texto = await request.text();
  if (texto.length > MAX_CUERPO) return { error: 413 };
  try { return { cuerpo: JSON.parse(texto) }; } catch { return { error: 400 }; }
}

async function filaPorLlave(env, columna, llave) {
  if (!LLAVE.test(llave)) return null;
  const f = await env.DB.prepare(`SELECT * FROM ficha_viva WHERE ${columna} = ? AND activa = 1`).bind(llave).first();
  return f || null;
}

function pintar(plantilla, { G, cfg, capa }) {
  for (const marca of ["/*DATOS*/null", "/*CFG*/null", "/*CAPA*/null"])
    if (plantilla.split(marca).length !== 2) throw new Error(`la plantilla no trae una sola ${marca}`);
  return plantilla
    .replace("/*DATOS*/null", () => enScript(G))
    .replace("/*CFG*/null", () => enScript(cfg))
    .replace("/*CAPA*/null", () => enScript(capa))
    .split("{{EMPRESA}}").join(escHtml(G.empresa));
}

/**
 * @param {string} plantilla  lib/ficha-viva.plantilla.html
 * @param {{ enviarAviso?: (env, aviso) => Promise<void> }} opciones  el aviso por correo (inyectable para probar)
 */
export function crearFichaViva(plantilla, opciones = {}) {
  const enviarAviso = opciones.enviarAviso || avisarPorCorreo;

  async function servirFicha(request, env, llave) {
    const f = await filaPorLlave(env, "llave", llave);
    if (!f) return noEncontrada();
    if ((await sha256hex(f.grafica)) !== f.sello) return new Response("Sealed measurement does not match its fingerprint", { status: 500, headers: CABECERAS });
    const G = JSON.parse(f.grafica);
    Object.assign(G, { _sello: f.sello, _idioma: f.idioma, _fecha: JSON.parse(f.fecha) });
    if (f.titular) G._titular = JSON.parse(f.titular);
    const c = await env.DB.prepare("SELECT capa FROM ficha_viva_capa WHERE llave = ?").bind(llave).first();
    const pedidos = await env.DB.prepare("SELECT texto, creado_utc FROM ficha_viva_pedido WHERE llave = ? ORDER BY id").bind(llave).all();
    const capa = c ? JSON.parse(c.capa) : {};
    capa.req = (pedidos.results || []).map((p) => ({ txt: p.texto, file: "", d: p.creado_utc.slice(0, 10) }));
    // Una revisión nuestra no cuenta como visita de la empresa.
    if (request.method === "GET" && !request.headers.get("x-rq-interno")) {
      const t = ahora();
      await env.DB.prepare("UPDATE ficha_viva SET vistas = vistas + 1, primera_vista_utc = COALESCE(primera_vista_utc, ?), ultima_vista_utc = ? WHERE llave = ?").bind(t, t, llave).run();
    }
    const cfg = { modo: "empresa", api: `/api/f/${llave}`, comprador: `${new URL(request.url).origin}/v/${f.llave_comprador}` };
    return new Response(pintar(plantilla, { G, cfg, capa }), { headers: { ...CABECERAS, "content-type": "text/html; charset=utf-8" } });
  }

  async function servirComprador(request, env, llave) {
    const f = await filaPorLlave(env, "llave_comprador", llave);
    if (!f) return noEncontrada();
    if ((await sha256hex(f.grafica)) !== f.sello) return new Response("Sealed measurement does not match its fingerprint", { status: 500, headers: CABECERAS });
    const completo = JSON.parse(f.grafica);
    const c = await env.DB.prepare("SELECT capa FROM ficha_viva_capa WHERE llave = ?").bind(f.llave).first();
    let sel = c ? JSON.parse(c.capa).sel : null;
    // Sin capa guardada, lo que la empresa ve preseleccionado: lo que calza o está confirmado.
    if (!sel || !Object.keys(sel).length) {
      const bueno = (v) => v === "calza" || v === "confirmado";
      sel = {};
      completo.cifras.forEach((x, i) => (sel["c" + i] = bueno(x.veredicto)));
      completo.puntos.forEach((p) => (sel[p.id] = bueno(p.veredicto)));
    }
    const G = Object.assign(filtrarParaComprador(completo, sel), { _sello: f.sello, _idioma: f.idioma, _fecha: JSON.parse(f.fecha) });
    if (request.method === "GET" && !request.headers.get("x-rq-interno"))
      await env.DB.prepare("UPDATE ficha_viva SET vistas_comprador = vistas_comprador + 1 WHERE llave = ?").bind(f.llave).run();
    const capa = { sel: Object.fromEntries([...G.cifras.map((_, i) => "c" + i), ...G.puntos.map((p) => p.id)].map((k) => [k, true])) };
    return new Response(pintar(plantilla, { G, cfg: { modo: "comprador" }, capa }), { headers: { ...CABECERAS, "content-type": "text/html; charset=utf-8" } });
  }

  async function guardarCapa(request, env, llave) {
    const f = await filaPorLlave(env, "llave", llave);
    if (!f) return noEncontrada();
    const { cuerpo, error } = await leerCuerpo(request);
    if (error) return json({ ok: false }, error);
    const capa = validarCapa(cuerpo);
    if (!capa) return json({ ok: false, error: "invalid layer" }, 400);
    const t = ahora();
    await env.DB.prepare(
      "INSERT INTO ficha_viva_capa (llave, capa, ediciones, actualizada_utc) VALUES (?, ?, 1, ?) " +
      "ON CONFLICT(llave) DO UPDATE SET capa = excluded.capa, ediciones = ediciones + 1, actualizada_utc = excluded.actualizada_utc"
    ).bind(llave, JSON.stringify(capa), t).run();
    return json({ ok: true });
  }

  async function recibirPedido(request, env, llave, ctx) {
    const f = await filaPorLlave(env, "llave", llave);
    if (!f) return noEncontrada();
    const { cuerpo, error } = await leerCuerpo(request);
    if (error) return json({ ok: false }, error);
    const texto = typeof cuerpo?.texto === "string" ? cuerpo.texto.trim() : "";
    if (!texto || texto.length > 2000) return json({ ok: false, error: "text required, up to 2000 characters" }, 400);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM ficha_viva_pedido WHERE llave = ?").bind(llave).first();
    if (n.n >= MAX_PEDIDOS) return json({ ok: false, error: "too many requests" }, 429);
    const t = ahora();
    const r = await env.DB.prepare("INSERT INTO ficha_viva_pedido (llave, texto, creado_utc) VALUES (?, ?, ?) RETURNING id").bind(llave, texto, t).first();
    // El pedido queda guardado aunque el correo falle; `avisado` dice si el aviso salió.
    const aviso = (async () => {
      try {
        await enviarAviso(env, { empresa: f.empresa, carpeta: f.carpeta, texto, id: r.id, cuando: t });
        await env.DB.prepare("UPDATE ficha_viva_pedido SET avisado = 1 WHERE id = ?").bind(r.id).run();
      } catch (e) { console.error("ficha viva: el aviso del pedido no salió:", e && e.message); /* queda avisado = 0 en D1 */ }
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(aviso); else await aviso;
    return json({ ok: true });
  }

  /** Devuelve una Response si la ruta es de la ficha viva, o null para que el Worker siga. */
  return async function manejarFichaViva(request, env, url, ctx) {
    let m;
    if (request.method === "GET" || request.method === "HEAD") {
      if ((m = url.pathname.match(/^\/f\/([^\/]+)\/?$/))) return servirFicha(request, env, m[1]);
      if ((m = url.pathname.match(/^\/v\/([^\/]+)\/?$/))) return servirComprador(request, env, m[1]);
    }
    if ((m = url.pathname.match(/^\/api\/f\/([^\/]+)\/(capa|pedido)$/))) {
      if (request.method !== "POST") return json({ ok: false }, 405);
      return m[2] === "capa" ? guardarCapa(request, env, m[1]) : recibirPedido(request, env, m[1], ctx);
    }
    return null;
  };
}

const unaLinea = (s) => String(s || "").replace(/[\r\n]+/g, " ").trim();

/** El correo a hello@ (texto puro, se prueba en Node). */
export function construirAviso(a) {
  const cuerpo = [`Pedido de medición desde la ficha viva`, `Empresa: ${a.empresa}`, `Carpeta: ${a.carpeta}`, `Cuándo (UTC): ${a.cuando}`, `id: ${a.id}`, ``, a.texto].join("\n");
  // Message-ID y Date: sin Message-ID, send_email rechaza el mensaje («invalid message-id», medido en local).
  const mid = `<ficha-viva-${a.id}-${Date.now()}@rosettaquantum.com>`;
  return `From: leads@rosettaquantum.com\r\nTo: hello@rosettaquantum.com\r\nMessage-ID: ${mid}\r\nDate: ${new Date().toUTCString()}\r\n` +
    `Subject: Ficha viva: pedido de ${unaLinea(a.empresa)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${cuerpo}`;
}

async function avisarPorCorreo(env, a) {
  const { EmailMessage } = await import("cloudflare:email");
  await env.MAILER.send(new EmailMessage("leads@rosettaquantum.com", "hello@rosettaquantum.com", construirAviso(a)));
}
