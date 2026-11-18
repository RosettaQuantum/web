#!/usr/bin/env python3
"""Pruebas de sonda_tls.py (13-nov-2026). Corre con: python3 -I vps/sonda-correo/test_sonda_tls.py

Sin red: los sockets y el DNS se sustituyen. Lo que se prueba es lo que esta sonda no puede romper:
  · sólo saluda nombres del dominio pedido, sólo al 443 y sólo a direcciones públicas;
  · un corte es «error» con su causa, nunca un veredicto;
  · el pedido trae lo que pidió el Worker, ni más ni menos;
  · el trabajador toma un pedido y lo entrega firmado, con la clave y el texto de la sonda de correo.
Que los ClientHello sean byte a byte los del Worker lo comprueba scripts/check-sonda-tls.mjs (corre
los dos lenguajes).
"""
import hashlib, hmac, json, os, socket, sys
from pathlib import Path

AQUI = Path(__file__).resolve().parent
os.environ["SONDA_CORREO_CLAVE"] = "k" * 48
sys.path.insert(0, str(AQUI))
import sonda_correo as C  # noqa: E402
import sonda_tls as T     # noqa: E402

pasa = falla = 0
def prueba(nombre, f):
    global pasa, falla
    try: f(); pasa += 1; print(f"  ok    {nombre}")
    except Exception as e: falla += 1; print(f"  FALLA {nombre}: {e}")
def igual(a, b, q=""):
    if a != b: raise AssertionError(f"{q}: {a!r} ≠ {b!r}")

# --- 1. a quién se saluda
prueba("un subdominio es del dominio", lambda: igual(T.es_del_dominio("api.ejemplo.cl", "ejemplo.cl"), True))
prueba("un dominio que sólo TERMINA igual no es del dominio", lambda: igual(T.es_del_dominio("malejemplo.cl", "ejemplo.cl"), False))
prueba("un nombre ajeno no es del dominio", lambda: igual(T.es_del_dominio("otro.cl", "ejemplo.cl"), False))
prueba("una IP no es un nombre", lambda: igual(T.es_del_dominio("10.0.0.1", "ejemplo.cl"), False))

real_gai = socket.getaddrinfo
def resuelve_a(ip):
    fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
    socket.getaddrinfo = lambda *a, **k: [(fam, socket.SOCK_STREAM, 6, "", (ip, 443))]
for ip in ["127.0.0.1", "10.1.2.3", "192.168.0.10", "169.254.169.254", "100.64.0.1", "::1", "fd00::1"]:
    def _no(ip=ip):
        resuelve_a(ip)
        r = T.saludo("www.ejemplo.cl", C.SOLO_HIB, False)
        igual((r["grupo"], "no pública" in (r["error"] or "")), (None, True), ip)
    prueba(f"un nombre que resuelve a {ip} no se saluda", _no)
socket.getaddrinfo = real_gai

# --- 2. un corte es error, nunca veredicto
class SockCorta:
    def __init__(self, *a): pass
    def settimeout(self, t): pass
    def connect(self, a): raise ConnectionResetError("Connection reset by peer")
    def close(self): pass
real_sock = socket.socket
socket.getaddrinfo = lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
socket.socket = SockCorta
def _corte():
    r = T.saludo("www.ejemplo.cl", C.SOLO_HIB, False)
    igual((r["grupo"], r["alerta"], r["error"].startswith("ConnectionResetError")), (None, None, True))
prueba("un corte vuelve como error con su causa, sin grupo ni alerta", _corte)
prueba("el certificado cortado vuelve sin DER y con su causa", lambda: igual((T.certificado("www.ejemplo.cl")["der_b64"], bool(T.certificado("www.ejemplo.cl")["error"])), (None, True)))

# una respuesta real: alerta TLS 2/40 (handshake_failure) al saludo B
class SockAlerta(SockCorta):
    def connect(self, a): pass
    def sendall(self, b): self.enviado = b
    def recv(self, n):
        if not hasattr(self, "_q"): self._q = bytearray(b"\x15\x03\x03\x00\x02\x02\x28")
        x = bytes(self._q[:n]); del self._q[:n]; return x
socket.socket = SockAlerta
prueba("una alerta TLS es medición (alert 2/40), no error", lambda: igual(T.saludo("www.ejemplo.cl", C.SOLO_HIB, False)["alerta"], "alert 2/40"))
socket.socket = real_sock; socket.getaddrinfo = real_gai

# --- 3. el pedido: lo que pidió el Worker, sólo del dominio
vistos = []
T.saludo = lambda h, g, s: (vistos.append((h, tuple(g), s)), {"grupo": "x25519", "hrr": False, "alerta": None, "error": None, "ms": 1})[1]
T.certificado = lambda h: (vistos.append((h, "cert")), {"der_b64": "AA==", "error": None, "ms": 1})[1]
def _pedido():
    vistos.clear()
    r = T.medir_pedido({"dominio": "ejemplo.cl", "www": "www.ejemplo.cl", "borde": True, "certificado": True,
                        "hosts": ["api.ejemplo.cl", "intruso.otro.cl", "api.ejemplo.cl"]})
    igual(sorted(r["borde"].keys()), ["A_como_navegador", "B_solo_hibrido", "C_eleccion_libre"], "borde")
    igual(sorted(r["hosts"].keys()), ["api.ejemplo.cl"], "sólo nombres del dominio, sin repetir")
    igual(sorted(r["hosts"]["api.ejemplo.cl"].keys()), ["A", "B"], "A y B por nombre")
    igual(any(h == "intruso.otro.cl" for h, *_ in vistos), False, "el nombre ajeno no se saludó")
    igual(len(vistos), 3 + 1 + 2, "3 saludos al borde + certificado + 2 por nombre")
prueba("medir_pedido: borde (A, B, C), certificado y A+B por nombre, nada ajeno", _pedido)
def _sin_borde():
    vistos.clear()
    r = T.medir_pedido({"dominio": "ejemplo.cl", "www": "www.ejemplo.cl", "borde": False, "certificado": False, "hosts": ["a.ejemplo.cl"]})
    igual((r["borde"], r["certificado"], len(vistos)), (None, None, 2))
prueba("sin borde ni certificado pedidos: sólo los nombres", _sin_borde)
def _sitio_ajeno():
    try: T.medir_pedido({"dominio": "ejemplo.cl", "www": "www.otro.cl", "borde": True}); raise AssertionError("no rechazó")
    except ValueError: pass
prueba("un sitio que no es del dominio se rechaza", _sitio_ajeno)

# --- 4. el trabajador: toma, mide y entrega firmado (mismo texto firmado que la sonda de correo)
llamadas = []
def llamar_falso(base, metodo, ruta, cuerpo="", timeout=None):
    h = C.cabeceras(metodo, ruta, cuerpo)
    esperado = hmac.new(("k" * 48).encode(), C.texto_firmado(metodo, ruta, h["x-ts"], cuerpo).encode(), hashlib.sha256).hexdigest()
    llamadas.append((metodo, ruta, h["x-firma"] == esperado, cuerpo))
    if ruta == "/api/sondas/tls/pendiente":
        return 200, json.dumps({"ok": True, "id": "0" * 8 + "-0000-0000-0000-" + "0" * 12, "pedido": {"dominio": "ejemplo.cl", "www": "www.ejemplo.cl", "borde": True, "certificado": False, "hosts": []}}).encode()
    return 200, b'{"ok":true}'
C.llamar = llamar_falso
def _vuelta():
    llamadas.clear()
    r = T.una_vuelta("https://x.example", medir=lambda p: {"dominio": p["dominio"], "borde": {}, "hosts": {}})
    igual(r.startswith("entregado ejemplo.cl"), True, r)
    igual([(m, ru, f) for m, ru, f, _ in llamadas], [("GET", "/api/sondas/tls/pendiente", True), ("POST", "/api/sondas/tls/00000000-0000-0000-0000-000000000000/resultado", True)])
prueba("una vuelta: pregunta firmado, mide y entrega firmado", _vuelta)
def _error_entrega():
    llamadas.clear()
    T.una_vuelta("https://x.example", medir=lambda p: (_ for _ in ()).throw(OSError("sin red")))
    igual(json.loads(llamadas[-1][3])["error"].startswith("OSError"), True)
prueba("si la medición lanza, entrega el error (el Worker lo lee como «no medido»)", _error_entrega)

def _ventana():
    # 14-nov-2026: una pregunta colgada + la pausa tras el error + el ciclo tienen que caber holgados
    # en la ventana de 30 s que la página espera al VPS (lib/sonda-tls-vps.mjs ESPERA_MS). Con 20+10+2
    # no cabían y la medición salía «sin nota».
    import re, pathlib
    src = pathlib.Path(__file__).with_name("sonda_tls.py").read_text()
    t = int(re.search(r'"/api/sondas/tls/pendiente", timeout=(\d+)', src).group(1))
    pausa = int(re.search(r'"error", type\(e\).__name__[^\n]*\n\s*time\.sleep\((\d+)\)', src).group(1))
    js = pathlib.Path(__file__).parents[2].joinpath("lib", "sonda-tls-vps.mjs").read_text()
    espera = int(re.search(r'ESPERA_MS = (\d+)_?(\d*)', js).group(0).split("=")[1].strip().replace("_", "").rstrip(";"))
    assert (t + pausa + C.POLL) * 1000 <= espera / 2, f"peor hueco {t + pausa + C.POLL} s no cabe en la mitad de {espera // 1000} s"
prueba("una pregunta colgada no se come la ventana de la página", _ventana)

def _tope():
    # 18-nov-2026: el tope de nombres por medición es UNO (MAX_SONDEADOS de public/js/qex-nucleo.mjs). El VPS
    # no puede importarlo: lo repite como MAX_NOMBRES = tope + 2 (el sitio y su certificado). Si el tope sube
    # en el núcleo y aquí no, el VPS recorta en silencio lo que el Worker le pide.
    import re, pathlib
    js = pathlib.Path(__file__).parents[2].joinpath("public", "js", "qex-nucleo.mjs").read_text()
    tope = int(re.search(r"export const MAX_SONDEADOS = (\d+);", js).group(1))
    assert T.MAX_NOMBRES == tope + 2, f"sonda_tls.py MAX_NOMBRES = {T.MAX_NOMBRES}; el núcleo dice tope {tope} (+2 = {tope + 2})"
prueba("el tope de nombres del VPS es el del núcleo + 2", _tope)

# --- 5. B1 (16-nov-2026): un servidor que sólo acepta TLS 1.3 entrega igual su hoja (servidores reales, locales)
import importlib, ssl, subprocess, tempfile, threading  # noqa: E402
socket.socket = real_sock
socket.getaddrinfo = real_gai
T = importlib.reload(T)   # las pruebas de arriba sustituyeron T.certificado: aquí va el de verdad
def _servidor(version):
    d = tempfile.mkdtemp()
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", f"{d}/k.pem",
                    "-out", f"{d}/c.pem", "-days", "2", "-subj", "/CN=prueba13.example"], check=True, capture_output=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(f"{d}/c.pem", f"{d}/k.pem")
    ctx.minimum_version = ctx.maximum_version = version
    srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(4)
    def atender():
        for _ in range(4):
            try:
                c, _a = srv.accept()
                try: ctx.wrap_socket(c, server_side=True).close()
                except Exception: c.close()
            except Exception: return
    threading.Thread(target=atender, daemon=True).start()
    der = ssl.PEM_cert_to_DER_cert(open(f"{d}/c.pem").read())
    return srv.getsockname()[1], der
real_ip = T.ip_publica
saltados = []
# El caso 1.3 necesita un Python con TLS 1.3 (el de la imagen del VPS lo tiene). Si éste no lo tiene (macOS
# trae LibreSSL 2.8), NO se da por bueno: se cuenta como saltado en la línea final, con la causa.
casos = [(ssl.TLSVersion.TLSv1_2, "sólo TLS 1.2")]
if getattr(ssl, "HAS_TLSv1_3", False): casos.insert(0, (ssl.TLSVersion.TLSv1_3, "sólo TLS 1.3"))
else: saltados.append(f"B1 por TLS 1.3: este Python ({ssl.OPENSSL_VERSION}) no tiene TLS 1.3; correr en la imagen del VPS")
for version, nombre in casos:
    def _b1(version=version, nombre=nombre):
        puerto, der = _servidor(version)
        T.ip_publica = lambda h, p=puerto: (socket.AF_INET, ("127.0.0.1", p))
        r = T.certificado("prueba13.example")
        igual((r["error"], r["der_b64"] == __import__("base64").b64encode(der).decode(), r.get("tls")),
              (None, True, "1.3" if version == ssl.TLSVersion.TLSv1_3 else None), nombre)
    prueba(f"B1: un servidor {'que sólo acepta TLS 1.3' if version == ssl.TLSVersion.TLSv1_3 else 'TLS 1.2'} entrega su hoja (la misma del servidor)", _b1)
T.ip_publica = real_ip

# --- 6. 18-nov-2026: el peor caso con 15 nombres MUDOS cabe en la mitad de la ventana de la página
# EL CASO REAL (medido en producción el 18-nov con uchile.cl): un nombre que resuelve y no contesta en 443 le
# cuesta 8 s al Worker y, como el Worker no pudo saludarlo, OTROS 8 s al VPS, en serie. Con 8 hilos, 15 mudos
# eran 34 saludos en 5 tandas: 40 s de VPS, en una ventana de 30. Se prueba de dos formas:
#   (a) la cuenta desde el código: tandas = ceil(saludos del peor pedido / hilos), peor = tandas × ESPERA, y
#       tiene que caber en la mitad de ESPERA_MS (la otra mitad es el hueco de la prueba de arriba);
#   (b) la medición: 15 nombres mudos de verdad (un servidor local que acepta la conexión y no contesta nada,
#       como los mudos de uchile.cl) con ESPERA corta; el pedido entero tarda UNA espera, no cinco, y cada
#       saludo sale «error» con su causa (el resultado no cambia: sólo cuántos esperan juntos).
# MUTACIÓN: sonda_tls.py con 8 hilos (el comportamiento hasta el 18-nov) → (a) y (b) gritan.
import math, re as _re, time as _time  # noqa: E402

def _espera_pagina_ms():
    js = AQUI.parents[1].joinpath("lib", "sonda-tls-vps.mjs").read_text()
    return int(_re.search(r"ESPERA_MS = (\d+)_?(\d*)", js).group(0).split("=")[1].strip().replace("_", "").rstrip(";"))

def _peor_pedido(M):
    return M.SALUDOS_FIJOS + 2 * (M.MAX_NOMBRES - 2)

def _cuenta(M):
    tandas = math.ceil(_peor_pedido(M) / M.HILOS)
    peor = tandas * M.ESPERA
    assert peor * 1000 <= _espera_pagina_ms() / 2, f"15 mudos: {_peor_pedido(M)} saludos en {M.HILOS} hilos = {tandas} tandas de {M.ESPERA} s = {peor} s; no cabe en la mitad de {_espera_pagina_ms() // 1000} s"

def _mudos(M, espera=0.4):
    srv = real_sock(); srv.bind(("127.0.0.1", 0)); srv.listen(128)       # acepta (el kernel completa la conexión) y calla
    puerto = srv.getsockname()[1]
    ip0, esp0 = M.ip_publica, M.ESPERA
    M.ip_publica = lambda h, p=puerto: (socket.AF_INET, ("127.0.0.1", p)); M.ESPERA = espera
    try:
        hosts = [f"mudo{i}.ejemplo.cl" for i in range(M.MAX_NOMBRES - 2)]
        t0 = _time.time()
        r = M.medir_pedido({"dominio": "ejemplo.cl", "www": "www.ejemplo.cl", "borde": True, "certificado": True, "hosts": hosts})
        dt = _time.time() - t0
    finally:
        M.ip_publica, M.ESPERA = ip0, esp0; srv.close()
    saludos = [x for h in r["hosts"].values() for x in h.values()] + list(r["borde"].values()) + [r["certificado"]]
    igual(len(saludos), _peor_pedido(M), "saludos del pedido")
    igual(all(x["error"] and x.get("grupo") is None for x in saludos), True, "cada saludo mudo es «error» con su causa, nunca un veredicto")
    assert dt < 2 * espera, f"15 mudos tardaron {dt:.2f} s con ESPERA {espera} s: más de una espera (van en tandas)"

prueba("15 mudos: la cuenta desde el código cabe en la mitad de la ventana de la página", lambda: _cuenta(T))
prueba("15 mudos de verdad (servidor local que no contesta): una sola espera, cada saludo «error»", lambda: _mudos(T))

def _mutacion():
    src = AQUI.joinpath("sonda_tls.py").read_text()
    viejo = "    with ThreadPoolExecutor(max_workers=max(1, min(HILOS, len(tareas)))) as ex:\n"
    assert src.count(viejo) == 1, "la mutación no entra: el texto a cambiar no está una vez"
    tmp = AQUI.joinpath(f"zz_sonda_tls_mutante_{os.getpid()}.py")
    tmp.write_text(src.replace(viejo, "    with ThreadPoolExecutor(max_workers=8) as ex:\n").replace("HILOS = SALUDOS_FIJOS + 2 * (MAX_NOMBRES - 2)", "HILOS = 8"))
    try:
        M = importlib.import_module(tmp.stem)
        for nombre, f in [("la cuenta", lambda: _cuenta(M)), ("la medición", lambda: _mudos(M))]:
            try: f()
            except AssertionError: continue
            raise AssertionError(f"MUTACIÓN 8 hilos: {nombre} NO gritó")
    finally:
        tmp.unlink(missing_ok=True); sys.modules.pop(tmp.stem, None)
prueba("MUTACIÓN: con 8 hilos (hasta el 18-nov) la cuenta y la medición gritan", _mutacion)

# --- 7. los seis grupos ML-KEM (16-dic-2026). Cada regla con un caso que grita y uno que se calla.
import struct  # noqa: E402
def _grupos_ofrecidos(ch):
    """Del ClientHello crudo: (grupos de supported_groups, largo de la lista de key_share)."""
    b = ch[5 + 4:]; i = 2 + 32; i += 1 + b[i]; i += 2 + struct.unpack(">H", b[i:i + 2])[0]; i += 1 + b[i]
    fin = i + 2 + struct.unpack(">H", b[i:i + 2])[0]; i += 2; sg = ks = None
    while i < fin:
        t, l = struct.unpack(">HH", b[i:i + 4]); d = b[i + 4:i + 4 + l]; i += 4 + l
        if t == 0x000a: sg = [struct.unpack(">H", d[j:j + 2])[0] for j in range(2, len(d), 2)]
        if t == 0x0033: ks = struct.unpack(">H", d[:2])[0]
    return sg, ks
fijo = lambda n: b"\x07" * n
IANA = {0x11ec: "X25519MLKEM768", 0x11eb: "SecP256r1MLKEM768", 0x11ed: "SecP384r1MLKEM1024",
        0x0200: "MLKEM512", 0x0201: "MLKEM768", 0x0202: "MLKEM1024"}   # registro IANA TLS Supported Groups
prueba("los seis grupos son los del registro IANA, sin repetidos", lambda: igual(dict(T.GRUPOS_MLKEM), IANA))
prueba("para X25519MLKEM768 el saludo es byte a byte el B de siempre",
       lambda: igual(C.hello("x.cl", [0x11ec], False, fijo), C.hello("x.cl", C.SOLO_HIB, False, fijo)))
def _uno_por_saludo():
    for c, n in T.GRUPOS_MLKEM:
        igual(_grupos_ofrecidos(C.hello("x.cl", [c], False, fijo)), ([c], 0), n)
prueba("cada saludo ofrece UN grupo y una lista de claves vacía", _uno_por_saludo)
prueba("el lector de la prueba grita si el saludo ofrece más de un grupo",
       lambda: igual(_grupos_ofrecidos(C.hello("x.cl", C.LIBRE, False, fijo))[0] == [0x11ec], False))

SANO = {"grupo": "X25519MLKEM768", "hrr": True, "alerta": None, "error": None}
CAIDO = {"grupo": None, "hrr": None, "alerta": None, "error": "TimeoutError: timed out"}
ALERTA = {"grupo": None, "hrr": None, "alerta": "alert 2/40", "error": None}
J = lambda x, ctl=SANO, n="MLKEM768": T.juzgar_grupo(x, n, ctl)[0]
prueba("grita: un HelloRetryRequest que pide el grupo es «soporta»",
       lambda: igual(J({"grupo": "MLKEM768", "hrr": True, "alerta": None, "error": None}), "soporta"))
prueba("grita: una alerta con el control sano es «no_soporta»", lambda: igual(J(ALERTA), "no_soporta"))
prueba("se calla: un silencio NUNCA es «no_soporta»", lambda: igual(J(CAIDO), "indeterminado"))
prueba("se calla: una alerta con el control caído es «indeterminado»", lambda: igual(J(ALERTA, CAIDO), "indeterminado"))
prueba("se calla: una alerta con el control también en alerta es «indeterminado»", lambda: igual(J(ALERTA, ALERTA), "indeterminado"))
prueba("un servidor que pide OTRO grupo es «anomalo», no «soporta»",
       lambda: igual(J({"grupo": "X25519MLKEM768", "hrr": True, "alerta": None, "error": None}), "anomalo"))

def _falso(host, grupos, share):   # el servidor de mentira: soporta el primer híbrido, rechaza los puros, calla el resto
    if share: return dict(SANO)
    n = dict(T.GRUPOS_MLKEM)[grupos[0]]
    if n == "X25519MLKEM768": return {"grupo": n, "hrr": True, "alerta": None, "error": None, "ms": 1}
    if n.startswith("MLKEM"): return {**ALERTA, "ms": 1}
    return {**CAIDO, "ms": 1}
def _resumen():
    r = T.medir_grupos("x.cl", _falso)
    igual(r["resumen"], {"probados": 6, "soporta": 1, "no_soporta": 3, "indeterminado": 2, "anomalo": 0})
    igual(list(r["por_grupo"]), [n for _, n in T.GRUPOS_MLKEM], "orden")
prueba("el resumen trae su denominador y cuadra grupo por grupo", _resumen)

real_saludo = T.saludo
T.saludo = _falso
prueba("un pedido SIN «grupos» no los mide (el QEX de hoy no cambia)",
       lambda: igual("grupos" in T.medir_pedido({"dominio": "x.cl", "www": "www.x.cl", "borde": True}), False))
prueba("un pedido CON «grupos» trae los seis",
       lambda: igual(T.medir_pedido({"dominio": "x.cl", "www": "www.x.cl", "grupos": True})["grupos"]["resumen"]["probados"], 6))
T.saludo = real_saludo

for x in saltados: print(f"  SALTADO {x}")
print(f"\ncheck-sonda-tls (python): {pasa} pasaron, {falla} fallaron, {len(saltados)} saltados")
sys.exit(1 if falla else 0)
