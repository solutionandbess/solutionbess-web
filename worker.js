// Recibe las solicitudes de los dos formularios del sitio, avisa por correo y las guarda en Supabase.
//
// /api/* va siempre a este archivo (ver «run_worker_first» en wrangler.jsonc). El resto del sitio se sirve como
// archivo estático; si una dirección que no existe llega hasta aquí, se devuelve a los archivos (página 404).
//
// No usa claves secretas:
//   - para guardar usa la clave publicable de Supabase, la misma que ya está en el navegador
//     (la tabla sólo permite agregar filas: ver web/supabase/001_solicitudes.sql);
//   - para avisar usa el envío de correo de Cloudflare (binding AVISO), que en el plan gratis sólo puede escribir
//     a direcciones de destino verificadas de la cuenta.
// La dirección que recibe el aviso no está en este repositorio público: es el secreto AVISO_DESTINO, cargado en el
// panel de Cloudflare.
//
// Orden: primero se avisa y después se guarda. Si el aviso no salió o no confirmó a tiempo (falta el secreto, se
// alcanzó el tope de avisos, o el servicio de correo falló o no confirmó dentro de PLAZO_AVISO), la fila se guarda con
// el origen terminado en «-sinaviso», para que se vea en Supabase. Si lo que falla es guardar, el correo es la única
// copia. Si fallan las dos cosas antes de responder, se responde 502 y el navegador guarda directo con el origen
// terminado en «-directo». Si el servicio de correo todavía no confirmó a los 3 segundos, se responde igual y el resto
// (esperar la confirmación y guardar la fila con la marca que corresponda) sigue en segundo plano.

import { EmailMessage } from "cloudflare:email";

const SUPABASE = "https://faigzicszfwchejjiwrk.supabase.co/rest/v1/solicitudes";
const CLAVE_PUBLICA = "sb_publishable_Z0_aF3xhIaPyPPPKGtaAQQ_tGMOI600";
const ORIGENES_PERMITIDOS = ["https://solutionandbess.com", "https://www.solutionandbess.com"];
const REMITENTE = { email: "avisos@solutionandbess.com", name: "Web Solution & BESS" };
const TAMANO_MAXIMO = 8000; // caracteres del cuerpo; una solicitud completa ocupa menos de 6000
const VENCIMIENTOS = ["2026", "2027", "2028 o después", "No lo sé"];
const FORMULARIOS = { web: "Diagnóstico de renovación (Chile)", "web-latam": "Portada regional" };
const ES_CORREO = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// Plazos en milisegundos. En la prueba real del 30/11/2026 Cloudflare entregó el aviso en alrededor de un segundo,
// pero le confirmó el envío al Worker recién a los 11,1 segundos. Para no hacer esperar a la persona, se espera la
// confirmación hasta PLAZO_RESPUESTA (3) y, si no llegó, se contesta igual y se la sigue esperando en segundo plano
// (waitUntil) hasta PLAZO_AVISO (16 el primer intento, 17 entre todos los intentos); recién entonces se guarda la
// fila, con la marca que corresponda, con PLAZO_FONDO (11). waitUntil da 30 segundos contados desde la respuesta o
// desde que la persona se va, lo que pase primero: si se va enseguida, el aviso (hasta 17) y el guardado de fondo
// (hasta 11) comparten esos 30 y quedan 2 de margen. Si el aviso falla antes de responder, guardar decide entre 200 y
// 502 y se espera: tiene hasta PLAZO_PEDIDO (13) desde que llegó el pedido, nunca menos de PLAZO_GUARDAR (3). El
// navegador espera 15: los 2 restantes quedan para la red de quien escribe. Cuánto tarda de verdad la confirmación
// queda anotado en el registro. PLAZO_TOPE (1) es para la consulta del tope total de avisos: menos que PLAZO_RESPUESTA,
// para que un tope que no contesta se resuelva antes de responder.
const PLAZO_TOPE = 1000;
const PLAZO_RESPUESTA = 3000, PLAZO_AVISO = 16000, PLAZO_REINTENTO = 1000, PLAZO_PEDIDO = 13000, PLAZO_GUARDAR = 3000, PLAZO_FONDO = 11000;
// Códigos con los que el servicio de correo rechaza el envío por partes, antes de enviar, cuando el dominio del
// remitente no está habilitado para Email Sending. La documentación dice que un dominio con sólo Email Routing puede
// escribir a sus direcciones de destino verificadas con este binding; por si con esta cuenta no fuera así, ante esos
// códigos (o un TypeError) se reintenta con el mensaje MIME completo (EmailMessage, la API heredada de Email Routing).
const SIN_ENVIO_POR_PARTES = ["E_SENDER_DOMAIN_NOT_CONFIGURED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_NOT_VERIFIED"];
// Caracteres de control (menos tabulación y saltos de línea), separadores de línea Unicode y marcas de
// dirección de texto: Postgres no guarda algunos y otros sirven para disfrazar el asunto del correo.
const RAROS = new RegExp("[" + [[0, 8], [11, 12], [14, 31], [127, 159], [8232, 8233], [8234, 8238], [8294, 8297]]
  .map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");

const json = (estado, cuerpo) => new Response(JSON.stringify(cuerpo), {
  status: estado,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

const texto = (v) => (typeof v === "string" ? v.toWellFormed().replace(RAROS, "").replace(/\r\n?/g, "\n").trim() : "");
const unaLinea = (v) => v.replace(/[\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
const largo = (v) => [...v].length; // en caracteres, como char_length de Postgres

// Clave para el tope de envíos: la dirección IPv4 entera o, en IPv6, la red /64 (una sola conexión
// dispone de todas las direcciones de su /64).
function red(ip) {
  if (!ip.includes(":")) return ip;
  const [i, d = ""] = ip.split("::");
  const a = i ? i.split(":") : [], b = d ? d.split(":") : [];
  const g = ip.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a;
  return g.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

// Lee el cuerpo sin pasar de «maximo» bytes. Devuelve null si es más grande.
async function leerHasta(request, maximo) {
  if (!request.body) return "";
  const lector = request.body.getReader();
  const trozos = [];
  let total = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximo) { await lector.cancel(); return null; }
    trozos.push(value);
  }
  return new TextDecoder().decode(await new Blob(trozos).arrayBuffer());
}

// Error de un plazo vencido, para distinguirlo de un rechazo del servicio. Su texto no se anota: recibir() anota
// «Aviso sin confirmar en el plazo: puede haber salido igual».
class PlazoVencido extends Error { constructor() { super("Sin respuesta a tiempo"); } }

const conPlazo = (promesa, ms) => {
  let reloj;
  const tope = new Promise((_, rechazar) => { reloj = setTimeout(() => rechazar(new PlazoVencido()), ms); });
  return Promise.race([promesa, tope]).finally(() => clearTimeout(reloj));
};

// Devuelve la fila lista para guardar, o un mensaje de error. Reglas iguales o más estrictas que las de la tabla.
function validar(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return { error: "Formato no válido." };
  const fila = {
    nombre: unaLinea(texto(d.nombre)),
    empresa: unaLinea(texto(d.empresa)),
    cargo: unaLinea(texto(d.cargo)) || null,
    correo: texto(d.correo),
    telefono: unaLinea(texto(d.telefono)) || null,
    vencimiento: texto(d.vencimiento) || null,
    mensaje: texto(d.mensaje) || null,
    acepta_privacidad: d.acepta_privacidad === true,
    origen: texto(d.origen),
  };
  if (largo(fila.nombre) < 2 || fila.nombre.length > 120) return { error: "Falta el nombre." };
  if (largo(fila.empresa) < 2 || fila.empresa.length > 160) return { error: "Falta la empresa." };
  if (fila.cargo && fila.cargo.length > 120) return { error: "El cargo es demasiado largo." };
  if (fila.correo.length > 200 || !ES_CORREO.test(fila.correo)) return { error: "El correo no es válido." };
  if (fila.telefono && fila.telefono.length > 40) return { error: "El teléfono es demasiado largo." };
  if (fila.vencimiento && !VENCIMIENTOS.includes(fila.vencimiento)) return { error: "El vencimiento no es válido." };
  if (fila.mensaje && fila.mensaje.length > 2000) return { error: "El mensaje es demasiado largo." };
  if (!fila.acepta_privacidad) return { error: "Falta aceptar la política de privacidad." };
  if (!Object.prototype.hasOwnProperty.call(FORMULARIOS, fila.origen)) return { error: "Origen no válido." };
  return { fila };
}

// Cita el mensaje de la persona línea por línea («> »), para que no se confunda con el texto del aviso, y corta las
// líneas largas en trozos de hasta 76 caracteres (en un espacio, si hay uno cerca). Un cuadro de texto escrito sin
// Enter llega como una sola línea de hasta 2000 caracteres, y el correo no admite líneas de más de 998 bytes. El
// mensaje original queda entero en Supabase.
function citar(mensaje) {
  const salida = [];
  for (const linea of mensaje.split("\n")) {
    let resto = [...linea];
    do {
      let corte = resto.length;
      if (corte > 76) { const espacio = resto.lastIndexOf(" ", 75); corte = espacio >= 40 ? espacio + 1 : 76; }
      salida.push(("> " + resto.slice(0, corte).join("")).trimEnd());
      resto = resto.slice(corte);
    } while (resto.length);
  }
  return salida.join("\n");
}

// El asunto lleva el formulario y la empresa, no el nombre de la persona (Cloudflare conserva el asunto de cada
// envío en su registro de actividad de correo), y una referencia corta distinta en cada aviso, para que Gmail no junte
// en una conversación los avisos de dos personas de la misma empresa. El nombre y el resto de los datos van en el cuerpo.
function redactar(fila, conRespuesta, referencia) {
  const lineas = [
    "Formulario: " + FORMULARIOS[fila.origen],
    "",
    "Nombre: " + fila.nombre,
    "Empresa: " + fila.empresa,
    fila.cargo ? "Cargo: " + fila.cargo : null,
    "Correo: " + fila.correo,
    fila.telefono ? "Teléfono: " + fila.telefono : null,
    fila.vencimiento ? "Vencimiento del contrato: " + fila.vencimiento : null,
    "",
    fila.mensaje ? "Mensaje:\n" + citar(fila.mensaje) : "Sin mensaje.",
    "",
    "La solicitud también se guarda en Supabase (tabla solicitudes). Si no aparece ahí, este correo es la única copia.",
    conRespuesta
      ? "Para contestar, responde este correo eligiendo contacto@solutionandbess.com como remitente: la respuesta le llega a la persona que escribió."
      : "Para contestar, copia a mano la dirección de la línea «Correo»: no se pudo poner como dirección de respuesta.",
  ];
  // Asunto de 150 caracteres como máximo: si hace falta, se acorta la empresa (que va entera en el cuerpo).
  const inicio = "Solicitud nueva (" + FORMULARIOS[fila.origen] + "): ", fin = " · ref. " + referencia;
  const lugar = 150 - [...inicio].length - [...fin].length;
  return {
    asunto: inicio + [...fila.empresa].slice(0, lugar).join("") + fin,
    cuerpo: lineas.filter((l) => l !== null).join("\n"),
  };
}

// «plazo»: en segundo plano, PLAZO_FONDO; antes de responder, lo que quede de PLAZO_PEDIDO, nunca menos de
// PLAZO_GUARDAR (ver recibir()).
async function guardar(fila, plazo) {
  const corte = new AbortController();
  const reloj = setTimeout(() => corte.abort(), plazo);
  try {
    const r = await fetch(SUPABASE, {
      method: "POST",
      headers: { apikey: CLAVE_PUBLICA, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(fila),
      signal: corte.signal,
    });
    if (!r.ok) throw new Error("Supabase respondió " + r.status);
    return true;
  } finally {
    clearTimeout(reloj);
  }
}

// --- Mensaje MIME completo, para el envío heredado con EmailMessage (RFC 5322, RFC 2045 y RFC 2047) ---
// Nada de lo que escribe la persona entra «en crudo» en los encabezados: el asunto y el nombre del remitente van en
// palabras codificadas (UTF-8 + base64), el cuerpo va en base64 en líneas de 76 caracteres y las direcciones sólo
// se escriben si pasan direccionSegura(). Al final se revisa cada línea del encabezado: si algo no cumple, no se arma
// el mensaje (lanza un error) en lugar de mandar algo mal formado.

// Dirección que se puede escribir tal cual en un encabezado o usar como «responder a»: parte local con letras,
// cifras y . _ % + ' - (sin punto al principio, al final ni dos seguidos), dominio con etiquetas de letras, cifras y
// guiones, y terminación de letras (o «xn--» para dominios internacionales).
const ETIQUETA = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const DIRECCION_SEGURA = new RegExp(
  "^[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+'-]+)*@(?:" + ETIQUETA + "\\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$");
const direccionSegura = (d) =>
  typeof d === "string" && d.length <= 254 && d.indexOf("@") <= 64 && DIRECCION_SEGURA.test(d);

const utf8 = (s) => new TextEncoder().encode(s);

function base64(bytes) {
  let binario = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binario += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binario);
}

// Palabras «=?UTF-8?B?...?=» de 36 bytes como máximo (48 caracteres de base64, 60 en total). Nunca parte un
// carácter entre dos palabras (RFC 2047, sección 5) y deja cada línea plegada por debajo de 76 caracteres.
function palabras(cadena) {
  const grupos = [];
  let actual = [];
  for (const caracter of cadena) {
    const b = utf8(caracter);
    if (actual.length && actual.length + b.length > 36) { grupos.push(actual); actual = []; }
    actual.push(...b);
  }
  if (actual.length) grupos.push(actual);
  return grupos.map((g) => "=?UTF-8?B?" + base64(Uint8Array.from(g)) + "?=");
}

// Una sola línea: los saltos, tabulaciones, caracteres de control y separadores de línea Unicode pasan a ser
// espacios. (Los separadores se arman con fromCharCode para no dejar caracteres invisibles en el código.)
const NO_IMPRIMIBLES = new RegExp("[\\x00-\\x1f\\x7f-\\x9f" + String.fromCharCode(0x2028, 0x2029) + "]", "g");
const enUnaLinea = (v) => String(v ?? "").toWellFormed().replace(NO_IMPRIMIBLES, " ").replace(/ {2,}/g, " ").trim();

// Buzón «Nombre <dirección>». El nombre va tal cual si es corto y sólo tiene caracteres de «atom»; si no,
// en palabras codificadas. Devuelve trozos que se unen con un pliegue (CRLF + espacio).
function buzon(nombre, email) {
  const n = enUnaLinea(nombre);
  if (!n) return [email];
  if (n.length + email.length <= 60 && !n.includes("=?") && /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?: [A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(n)) {
    return [n + " <" + email + ">"];
  }
  return [...palabras(n), "<" + email + ">"];
}

// Fecha RFC 5322 en UTC: «Sun, 29 Nov 2026 17:20:07 +0000».
const fechaCorreo = (d) => d.toUTCString().replace(/GMT$/, "+0000");

// Cuerpo: saltos de línea CRLF (forma canónica del texto, RFC 2046), UTF-8, base64 en líneas de 76.
function cuerpoBase64(contenido) {
  const canonico = String(contenido ?? "").toWellFormed().replace(/\r\n|\r|\n/g, "\r\n");
  return base64(utf8(canonico)).replace(/.{1,76}/g, "$&\r\n");
}

// de: { email, name } · para: dirección · responderA: dirección o null · asunto y cuerpo: cadenas.
function armarMime({ de, para, responderA = null, asunto, cuerpo, fecha = new Date(), id = crypto.randomUUID() }) {
  if (!de || !direccionSegura(de.email)) throw new Error("Remitente no válido");
  if (!direccionSegura(para)) throw new Error("Destinatario no válido");
  if (responderA !== null && !direccionSegura(responderA)) throw new Error("Dirección de respuesta no válida");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error("Identificador no válido");
  const dominio = de.email.slice(de.email.lastIndexOf("@") + 1);
  const asuntoCodificado = palabras(enUnaLinea(asunto));
  const encabezado = [
    "From: " + buzon(de.name, de.email).join("\r\n "),
    "To: " + para,
    ...(responderA ? ["Reply-To: " + responderA] : []),
    "Subject:" + (asuntoCodificado.length ? " " + asuntoCodificado.join("\r\n ") : ""),
    "Date: " + fechaCorreo(fecha),
    "Message-ID: <" + id + "@" + dominio + ">",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ].join("\r\n");
  // Las líneas con palabras codificadas tienen un tope de 76 caracteres (RFC 2047, sección 2); las demás,
  // el máximo absoluto de 998 (RFC 5322, sección 2.1.1). Una dirección no se puede plegar.
  for (const linea of encabezado.split("\r\n")) {
    if (!/^[\x20-\x7e]+$/.test(linea) || linea.length > (linea.includes("=?") ? 76 : 998)) throw new Error("Encabezado mal formado");
  }
  return encabezado + "\r\n\r\n" + cuerpoBase64(cuerpo);
}

// Motivo de una falla para el registro, sin datos personales: el código de texto del servicio de correo («E_…») si lo
// hay; si no, el tipo de error (TypeError, AbortError cuando venció un plazo de fetch, etc.); y sólo para los errores
// comunes (Error), su mensaje, que es el de los errores propios de este archivo y el de Supabase («Supabase respondió …»).
const motivo = (e) => {
  if (!e) return "desconocido";
  if (typeof e.code === "string" && e.code) return e.code;
  if (e instanceof TypeError) return "TypeError";
  if (typeof e.name === "string" && e.name && e.name !== "Error") return e.name;
  return e.message || "desconocido";
};

// Un envío que no confirmó dentro de PLAZO_AVISO se sigue esperando (con waitUntil, Cloudflare mantiene vivo el
// Worker hasta 30 segundos después de la respuesta o de que la persona se vaya, lo que pase primero) sólo para anotar
// cuándo confirmó o por qué falló. No se reintenta, para no duplicar el aviso, y la fila se guarda marcada
// «-sinaviso». Si no aparece ninguna de las dos líneas, el servicio no contestó dentro de esa ventana.
function seguirTarde(ctx, envio, inicio) {
  const anotar = envio.then(
    () => console.log("Aviso confirmado tarde, a los " + (Date.now() - inicio) + " ms"),
    (e) => console.log("Aviso rechazado tarde, a los " + (Date.now() - inicio) + " ms: " + motivo(e)));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(anotar);
}

async function avisar(env, fila, ctx) {
  // El secreto se recorta por si se pegó con un salto de línea; si aun así no es una dirección simple, no se usa.
  const destino = typeof env.AVISO_DESTINO === "string" ? env.AVISO_DESTINO.trim() : "";
  if (!env.AVISO || !destino) throw new Error("Aviso sin configurar");
  if (!direccionSegura(destino)) throw new Error("AVISO_DESTINO no es una dirección válida");
  // Entre todos los intentos, el aviso no pasa de PLAZO_AVISO + PLAZO_REINTENTO desde aquí, incluida la consulta del tope.
  const hasta = Date.now() + PLAZO_AVISO + PLAZO_REINTENTO;
  // Tope de avisos por minuto, para que no se pueda llenar el buzón (Cloudflare lo cuenta en cada ubicación y es
  // aproximado). Si se alcanza, la fila se guarda marcada «-sinaviso». La consulta tiene un plazo de PLAZO_TOPE: si no
  // contesta, el aviso cuenta como no enviado antes de responder, y guardar decide entre 200 y 502 (sin plazo, el
  // pedido contestaba 200 a los 3 s y la fila no se guardaba nunca).
  let total;
  try {
    total = env.LIMITE_TOTAL ? await conPlazo(env.LIMITE_TOTAL.limit({ key: "avisos" }), PLAZO_TOPE) : { success: false };
  } catch (e) {
    throw e instanceof PlazoVencido ? new Error("Tope total sin respuesta") : e;
  }
  if (!total || !total.success) throw new Error("Tope total de avisos");
  const responderA = direccionSegura(fila.correo) ? fila.correo : null;
  const referencia = crypto.randomUUID().slice(0, 6);
  // Hasta tres intentos, cada uno sólo después de un rechazo explícito del servicio (nunca después de un plazo
  // vencido, para no duplicar el aviso): sin dirección de respuesta si el servicio rechazó el formato, y con el
  // mensaje MIME completo si rechazó el envío por partes. Entre todos no pasan de «hasta».
  let conRespuesta = responderA !== null, porPartes = true, plazo = Math.min(PLAZO_AVISO, hasta - Date.now());
  for (;;) {
    const { asunto, cuerpo } = redactar(fila, conRespuesta, referencia);
    const mensaje = porPartes
      ? { to: destino, from: REMITENTE, subject: asunto, text: cuerpo, ...(conRespuesta ? { replyTo: responderA } : {}) }
      : new EmailMessage(REMITENTE.email, destino, armarMime({ de: REMITENTE, para: destino, responderA: conRespuesta ? responderA : null, asunto, cuerpo }));
    // send() va dentro del try: si rechaza el objeto en el acto (un TypeError sin promesa), también pasa al respaldo.
    const inicio = Date.now();
    let envio;
    try {
      envio = env.AVISO.send(mensaje);
      await conPlazo(envio, plazo);
      console.log("Aviso confirmado a los " + (Date.now() - inicio) + " ms");
      return;
    } catch (e) {
      if (e instanceof PlazoVencido) { seguirTarde(ctx, envio, inicio); throw e; }
      const codigo = e && e.code;
      if (conRespuesta && codigo === "E_VALIDATION_ERROR") {
        conRespuesta = false;
        console.log("Aviso rechazado por formato (E_VALIDATION_ERROR): se intenta sin dirección de respuesta");
      } else if (porPartes && (e instanceof TypeError || SIN_ENVIO_POR_PARTES.includes(codigo))) {
        porPartes = false;
        console.log("Envío por partes rechazado (" + motivo(e) + "): se intenta con el mensaje completo");
      } else {
        throw e;
      }
    }
    plazo = hasta - Date.now();
    if (plazo <= 0) throw new Error("Sin tiempo para otro intento");
  }
}

async function recibir(request, env, ctx) {
  if (request.method !== "POST") return json(405, { ok: false, error: "Método no permitido." });
  // Sólo se aceptan envíos hechos desde las páginas del sitio.
  if (!ORIGENES_PERMITIDOS.includes(request.headers.get("Origin") || "")) return json(403, { ok: false, error: "Origen no permitido." });
  if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json")) return json(415, { ok: false, error: "Formato no admitido." });

  // Sin tope de envíos no se atiende: el navegador guarda por el camino directo, como antes.
  if (!env.LIMITE) return json(503, { ok: false, error: "No disponible." });
  const quien = red(request.headers.get("CF-Connecting-IP") || "sin-ip");
  const { success } = await env.LIMITE.limit({ key: "solicitud:" + quien });
  if (!success) return json(429, { ok: false, error: "Demasiados envíos seguidos. Espera un minuto." });

  // UTF-8 usa hasta 4 bytes por carácter.
  if (Number(request.headers.get("Content-Length")) > TAMANO_MAXIMO * 4) return json(413, { ok: false, error: "El envío es demasiado grande." });
  const crudo = await leerHasta(request, TAMANO_MAXIMO * 4);
  if (crudo === null || crudo.length > TAMANO_MAXIMO) return json(413, { ok: false, error: "El envío es demasiado grande." });
  let datos;
  try { datos = JSON.parse(crudo); } catch (e) { return json(400, { ok: false, error: "Formato no válido." }); }

  // Trampa para robots: una persona no ve este campo. Se contesta igual que a un envío bueno, sin guardar ni avisar.
  if (datos && typeof datos === "object" && texto(datos.zx_control)) return json(200, { ok: true });

  const { fila, error } = validar(datos);
  if (error) return json(400, { ok: false, error });

  // Primero el aviso y después la fila, para poder marcarla si el aviso no salió. «resuelto» termina en true si
  // Cloudflare confirmó el envío (la entrega no la confirma) y en false si falló o no confirmó dentro de PLAZO_AVISO.
  const fin = Date.now() + PLAZO_PEDIDO;
  const resuelto = avisar(env, fila, ctx).then(() => true, (e) => {
    // Un plazo vencido no prueba que el aviso no salió: el 30/11 los avisos llegaron aunque la confirmación tardó.
    console.log(e instanceof PlazoVencido ? "Aviso sin confirmar en el plazo: puede haber salido igual" : "No se envió el aviso: " + motivo(e));
    return false;
  });
  // Se espera la confirmación hasta PLAZO_RESPUESTA: «avisada» queda en true, en false o, si todavía no se sabe, en null.
  let reloj;
  const avisada = await Promise.race([resuelto, new Promise((listo) => { reloj = setTimeout(() => listo(null), PLAZO_RESPUESTA); })])
    .finally(() => clearTimeout(reloj));
  const fondo = ctx && typeof ctx.waitUntil === "function";
  const marcada = { ...fila, origen: fila.origen + "-sinaviso" };

  // Con el aviso confirmado, o todavía sin confirmar, se contesta enseguida y la fila se guarda en segundo plano con
  // PLAZO_FONDO: si estaba confirmado, ya; si no, cuando el aviso termine, con la marca que corresponda. En el segundo
  // caso, si después fallan el aviso y también guardar, la solicitud se pierde: es el riesgo que se acepta para no
  // hacer esperar a la persona (ver LEEME.md).
  if (fondo && avisada !== false) {
    if (avisada === null) console.log("Aviso sin confirmar a los " + PLAZO_RESPUESTA + " ms: se contesta y se sigue esperando");
    ctx.waitUntil(avisada ? guardarYAnotar(fila, PLAZO_FONDO, true) : resuelto.then((ok) => guardarYAnotar(ok ? fila : marcada, PLAZO_FONDO, ok)));
    return json(200, { ok: true });
  }
  // Con el aviso fallido, guardar decide entre 200 y 502, así que se espera: tiene lo que quede de PLAZO_PEDIDO, nunca
  // menos de PLAZO_GUARDAR. Sin ctx (en Cloudflare siempre está) no hay segundo plano: también se espera, y un aviso
  // todavía sin confirmar cuenta como no enviado.
  if (avisada === null) console.log("Aviso sin confirmar a los " + PLAZO_RESPUESTA + " ms y sin segundo plano: se guarda la fila marcada");
  const guardada = await guardarYAnotar(avisada ? fila : marcada, Math.max(PLAZO_GUARDAR, fin - Date.now()), avisada === true);

  // Alcanza con que la solicitud haya quedado en un lugar: el correo o la tabla.
  if (guardada || avisada) return json(200, { ok: true });
  return json(502, { ok: false, error: "No se pudo recibir la solicitud." });
}

async function guardarYAnotar(fila, plazo, avisada) {
  let guardada = false;
  try { guardada = await guardar(fila, plazo); } catch (e) { console.log("No se guardó en Supabase:", motivo(e)); }
  console.log("Solicitud recibida:", avisada ? "avisada" : "sin aviso", guardada ? "y guardada" : "y sin guardar");
  return guardada;
}

export default {
  async fetch(request, env, ctx) {
    const ruta = new URL(request.url).pathname;
    if (ruta === "/api/solicitud") {
      // El trabajo también queda en waitUntil: si la persona cierra la página o pierde la conexión antes de la respuesta,
      // Cloudflare puede cortar lo que sólo se espera con await, y la fila no se guardaría. Con waitUntil sigue hasta 30
      // segundos después de la desconexión: alcanza para el pedido (13 como máximo) o para el aviso más el guardado de
      // fondo (17 + 11).
      const trabajo = recibir(request, env, ctx);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(trabajo.catch(() => {}));
      try { return await trabajo; } catch (e) {
        console.log("Error inesperado:", motivo(e));
        return json(500, { ok: false, error: "Error inesperado." });
      }
    }
    if (ruta.startsWith("/api/")) return json(404, { ok: false, error: "No existe." });
    return env.ASSETS.fetch(request);
  },
};
