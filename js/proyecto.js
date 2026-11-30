// Formulario «Cuéntanos tu proyecto» de la portada regional.
// Valida campo por campo, arma un mensaje con país, tipo, etapa y escala, y envía la solicitud a
// /api/solicitud (worker.js), que la guarda en Supabase (proyecto solution-bess-web, tabla solicitudes)
// y avisa por correo. Si ese camino falla, la guarda directo en Supabase. La clave publicable está pensada
// para ir en el navegador: la tabla sólo permite agregar filas (ver web/supabase/001_solicitudes.sql).
//
// Contrato del HTML (ver web/latam/BRIEF.md):
//   <form id="form-proyecto" method="post" novalidate data-origen="web-latam"> … campos con name= nombre, empresa, cargo,
//   correo, telefono, pais, tipo, etapa, escala, mensaje, zx_control (trampa), acepta_privacidad …
//   <p id="estado-proyecto" role="status" aria-live="polite"></p></form>
//   <div id="gracias-proyecto" hidden tabindex="-1"> … <span data-gracias="correo"></span> … </div>
// Cada campo obligatorio va dentro de un contenedor .campo; el error se agrega ahí como <p class="error-campo">.
(() => {
  const URL_API = "https://faigzicszfwchejjiwrk.supabase.co/rest/v1/solicitudes";
  const CLAVE_PUBLICA = "sb_publishable_Z0_aF3xhIaPyPPPKGtaAQQ_tGMOI600";
  const CORREO_CONTACTO = "contacto@solutionandbess.com";

  const form = document.getElementById("form-proyecto");
  if (!form) return;
  const estado = document.getElementById("estado-proyecto");
  const gracias = document.getElementById("gracias-proyecto");
  const boton = form.querySelector("button[type=submit]");
  const limpio = (v) => (v == null ? "" : String(v)).trim();
  const campo = (n) => form.elements[n];

  // El botón de envío llega apagado en el HTML: sin este archivo no se envía nada (ni datos en la dirección
  // de la página). Aquí se enciende y se quita el aviso que sólo sirve cuando el script no corre.
  if (boton) boton.disabled = false;
  form.querySelectorAll("[data-sin-script]").forEach((n) => n.remove());

  const OBLIGATORIOS = {
    nombre: "Escribe tu nombre.",
    empresa: "Escribe el nombre de tu empresa u organización.",
    correo: "Escribe un correo válido, por ejemplo nombre@empresa.com.",
    pais: "Elige el país del proyecto.",
    tipo: "Elige el tipo de proyecto.",
    acepta_privacidad: "Marca la casilla para que podamos responderte.",
  };
  const ES_CORREO = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

  function valido(nombre) {
    const el = campo(nombre);
    if (!el) return false;
    if (el.type === "checkbox") return el.checked;
    const v = limpio(el.value);
    if (nombre === "correo") return ES_CORREO.test(v) && v.length <= 200;
    if (nombre === "nombre" || nombre === "empresa") return v.length >= 2;
    return v.length > 0;
  }

  function marcar(nombre, mensaje) {
    const el = campo(nombre);
    if (!el) return;
    const caja = el.closest(".campo") || el.parentElement;
    const idError = "error-" + nombre;
    let p = document.getElementById(idError);
    if (mensaje) {
      if (!p) { p = document.createElement("p"); p.className = "error-campo"; p.id = idError; caja.appendChild(p); }
      p.textContent = mensaje;
      el.setAttribute("aria-invalid", "true");
      el.setAttribute("aria-describedby", idError);
    } else {
      if (p) p.remove();
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    }
  }

  Object.keys(OBLIGATORIOS).forEach((n) => {
    const el = campo(n);
    if (!el) return;
    const revisar = () => { if (el.getAttribute("aria-invalid") && valido(n)) marcar(n, null); };
    el.addEventListener("input", revisar);
    el.addEventListener("change", revisar);
  });

  function decir(clase, texto, conCorreo) {
    estado.className = "estado" + (clase ? " " + clase : "");
    estado.textContent = texto;
    if (conCorreo) {
      const a = document.createElement("a");
      a.href = "mailto:" + CORREO_CONTACTO + "?subject=" + encodeURIComponent("Proyecto de ingeniería");
      a.textContent = CORREO_CONTACTO;
      estado.append(" ", a, ".");
    }
  }

  const datos = new URLSearchParams(location.hash.slice(1));
  const estimacion = datos.get("estimacion");
  if (estimacion !== null) {
    history.replaceState(history.state, "", "#f-nombre");
    const tipo = campo("tipo");
    const mensaje = campo("mensaje");
    const valorTipo = datos.get("tipo");
    if (estimacion.startsWith("Estimación preliminar (calculada en la web):") && estimacion.length <= 500 &&
        tipo && mensaje && [...tipo.options].some((opcion) => opcion.value === valorTipo)) {
      if (!tipo.value) tipo.value = valorTipo;
      const actual = limpio(mensaje.value);
      const texto = actual ? actual + "\n\n" + estimacion : estimacion;
      if (texto.length <= mensaje.maxLength) {
        mensaje.value = texto;
        decir("", "Agregamos tu estimación al mensaje. Completa tus datos para enviarla.");
      } else {
        decir("error", "Tu mensaje no tiene espacio para agregar la estimación. Acórtalo antes de volver a intentarlo.");
      }
    }
    campo("nombre")?.focus();
  }

  // Envía la fila. Primero al servidor del sitio (/api/solicitud), que la guarda y avisa por correo.
  // Si ese camino falla, se guarda directo en Supabase, como antes de que existiera el aviso. Esa fila lleva
  // el origen terminado en «-directo»: entró sin aviso por correo y hay que mirarla en el panel de Supabase.
  // (Si el servidor guarda la fila pero no pudo avisar, la marca él mismo con «-sinaviso».)
  const URL_SITIO = "/api/solicitud";
  async function enviar(fila) {
    const pedir = async (url, cabeceras, ms, cuerpo) => {
      const corte = new AbortController();
      const reloj = setTimeout(() => corte.abort(), ms);
      try {
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...cabeceras }, body: JSON.stringify(cuerpo), signal: corte.signal });
        return r.ok;
      } catch (e) {
        return false;
      } finally {
        clearTimeout(reloj);
      }
    };
    if (await pedir(URL_SITIO, {}, 15000, fila)) return true;
    decir("", "Enviando… está tardando más de lo normal. No cierres la página.");
    return pedir(URL_API, { apikey: CLAVE_PUBLICA, Prefer: "return=minimal" }, 12000, { ...fila, origen: fila.origen + "-directo" });
  }

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (boton.disabled) return;

    // Trampa para robots: una persona no ve este campo. Si llega con algo no se guarda,
    // pero se muestra el correo por si fue un autocompletado del navegador.
    const trampa = campo("zx_control");
    if (limpio(trampa?.value)) {
      trampa.value = "";
      decir("error", "No se envió el formulario. Tus datos siguen aquí. Vuelve a intentarlo o escríbenos a", true);
      return;
    }

    let primero = null;
    Object.entries(OBLIGATORIOS).forEach(([n, mensaje]) => {
      const ok = valido(n);
      marcar(n, ok ? null : mensaje);
      if (!ok && primero === null) primero = campo(n) ?? false;
    });
    if (primero !== null) {
      if (primero) {
        decir("error", "Revisa los campos marcados.");
        primero.focus();
      } else {
        decir("error", "El formulario no está disponible. Escríbenos a", true);
      }
      return;
    }

    const valor = (n) => (campo(n) ? limpio(campo(n).value) : "");
    const ficha = [
      ["País", valor("pais")], ["Proyecto", valor("tipo")], ["Etapa", valor("etapa")], ["Escala", valor("escala")],
    ].filter(([, v]) => v).map(([k, v]) => k + ": " + v).join(" · ");
    const texto = valor("mensaje");
    const mensaje = ficha + (texto ? "\n\n" + texto : "");
    if (mensaje.length > 2000) {
      marcar("mensaje", "Acorta tu mensaje para que quepa junto con los datos del proyecto.");
      decir("error", "Revisa el mensaje antes de enviar.");
      campo("mensaje").focus();
      return;
    }
    marcar("mensaje", null);

    const fila = {
      nombre: valor("nombre").slice(0, 120),
      empresa: valor("empresa").slice(0, 160),
      cargo: valor("cargo").slice(0, 120) || null,
      correo: valor("correo"),
      telefono: valor("telefono").slice(0, 40) || null,
      mensaje,
      acepta_privacidad: true,
      origen: (form.dataset.origen || "web-latam").slice(0, 60),
    };

    const editables = [...form.querySelectorAll("input:enabled, select:enabled, textarea:enabled")];
    editables.forEach((el) => { el.disabled = true; });
    boton.disabled = true;
    decir("", "Enviando…");
    try {
      if (!(await enviar(fila))) throw new Error("sin respuesta");
      if (gracias) {
        gracias.querySelectorAll("[data-gracias=correo]").forEach((e) => { e.textContent = fila.correo; });
        form.hidden = true;
        gracias.hidden = false;
        gracias.focus();
      } else {
        form.reset();
        decir("ok", "Gracias. Recibimos tu proyecto y te escribiremos a tu correo.");
      }
    } catch (e) {
      decir("error", "No pudimos enviar tu mensaje. Tus datos siguen en el formulario: inténtalo de nuevo o escríbenos a", true);
    } finally {
      editables.forEach((el) => { el.disabled = false; });
      boton.disabled = false;
    }
  });
})();
