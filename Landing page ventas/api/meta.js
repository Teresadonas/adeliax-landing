// API de conversiones de Meta: recibe desde la landing una copia de cada evento del píxel
// y se la envía a Meta desde el servidor (así llega aunque el navegador bloquee el píxel).
//
// Los tokens NO están en el código. Se guardan en Vercel → Settings → Environment Variables:
//   META_CAPI_TOKEN  token de la API de conversiones (obligatorio)
//   CALENDLY_TOKEN   token personal de Calendly (opcional: comprueba cada reserva y añade email y teléfono cifrados)
//   META_TEST_CODE   código de «Probar eventos» de Meta (solo mientras se prueba; después se borra)

const crypto = require("crypto");

const PIXEL_ID = "1658364129324589";   // el mismo número que en index.html
const VERSION_API = "v26.0";
const EVENTOS = ["PageView", "ViewContent", "Schedule"];
const INVITADO_CALENDLY = /^https:\/\/api\.calendly\.com\/scheduled_events\/[\w-]+\/invitees\/([\w-]+)$/;
const UNA_HORA = 60 * 60 * 1000;

const cifra = (valor) => crypto.createHash("sha256").update(valor).digest("hex");
const texto = (valor, max = 500) => (typeof valor === "string" ? valor.slice(0, max) : "");

// Meta compara el teléfono solo con dígitos y con prefijo de país
function normalizaTelefono(valor) {
  let n = String(valor || "").replace(/\D/g, "").replace(/^00/, "");
  if (/^[6789]\d{8}$/.test(n)) n = "34" + n;   // número español escrito sin +34
  return n.length >= 10 ? n : "";
}

// Nombres en minúsculas y sin espacios ni signos, como los compara Meta
const normalizaNombre = (valor) => String(valor || "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");

const hostDe = (req) => req.headers["x-forwarded-host"] || req.headers.host;

// Solo se aceptan llamadas hechas desde la propia landing
function mismaWeb(req) {
  try { return new URL(req.headers.origin || req.headers.referer).host === hostDe(req); } catch { return false; }
}

function urlDeOrigen(url, req) {
  try { if (new URL(url).host === hostDe(req)) return url; } catch {}
  return req.headers.referer || `https://${hostDe(req)}/`;
}

// Pide a Calendly los datos de quien acaba de reservar. Si la reserva no existe, está cancelada
// o tiene más de una hora, se descarta: así nadie puede inventarse conversiones llamando a esta función.
async function reservaCalendly(uri) {
  const r = await fetch(uri, {
    headers: { Authorization: `Bearer ${process.env.CALENDLY_TOKEN}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) return null;
  const invitado = (await r.json()).resource;
  if (!invitado || invitado.status !== "active") return null;
  if (Date.now() - Date.parse(invitado.created_at) > UNA_HORA) return null;
  return invitado;
}

// Email, nombre y teléfono de la reserva, cifrados con SHA-256 (Meta nunca recibe los datos en claro)
function datosDeReserva(invitado) {
  const datos = {};
  if (invitado.email) datos.em = [cifra(invitado.email.trim().toLowerCase())];
  const partes = String(invitado.name || "").trim().split(/\s+/);
  const nombre = normalizaNombre(invitado.first_name || partes[0]);
  const apellidos = normalizaNombre(invitado.last_name || partes.slice(1).join(""));
  if (nombre) datos.fn = [cifra(nombre)];
  if (apellidos) datos.ln = [cifra(apellidos)];
  const pregunta = (invitado.questions_and_answers || []).find((q) => /tel[eé]fono|m[oó]vil|phone|whatsapp/i.test(q.question));
  const telefono = normalizaTelefono(invitado.text_reminder_number || (pregunta && pregunta.answer));
  if (telefono) datos.ph = [cifra(telefono)];
  return datos;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const token = process.env.META_CAPI_TOKEN;
  if (!token || !/^\d+$/.test(PIXEL_ID)) return res.status(503).json({ ok: false, error: "Falta configurar el píxel o el token" });
  if (!mismaWeb(req)) return res.status(403).json({ ok: false });

  let b;
  try { b = req.body; } catch { b = null; }
  if (!b || typeof b !== "object" || !EVENTOS.includes(b.evento)) return res.status(400).json({ ok: false });

  const user_data = {
    client_ip_address: String(req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim() || undefined,
    client_user_agent: req.headers["user-agent"],
    fbp: texto(b.fbp, 200) || undefined,
    fbc: texto(b.fbc) || undefined,
  };
  let eventId = texto(b.eventId, 100);

  if (b.evento === "Schedule") {
    const coincide = INVITADO_CALENDLY.exec(texto(b.invitee));
    if (!coincide) return res.status(400).json({ ok: false });
    eventId = "Schedule-" + coincide[1];   // el mismo identificador que usa el navegador
    if (process.env.CALENDLY_TOKEN) {
      const invitado = await reservaCalendly(coincide[0]).catch(() => null);
      if (!invitado) return res.status(400).json({ ok: false, error: "Reserva no encontrada" });
      Object.assign(user_data, datosDeReserva(invitado));
    }
  }
  if (!eventId) return res.status(400).json({ ok: false });

  const evento = {
    event_name: b.evento,
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: "website",
    event_source_url: urlDeOrigen(b.url, req),
    user_data,
  };
  const contenido = texto(b.datos && b.datos.content_name, 100);
  if (contenido) evento.custom_data = { content_name: contenido };

  const cuerpo = { data: [evento] };
  if (process.env.META_TEST_CODE) cuerpo.test_event_code = process.env.META_TEST_CODE;

  try {
    const r = await fetch(`https://graph.facebook.com/${VERSION_API}/${PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(8000),
    });
    const respuesta = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("Meta rechazó el evento", b.evento, r.status, JSON.stringify(respuesta.error || respuesta));
      return res.status(502).json({ ok: false });
    }
    return res.status(200).json({ ok: true, recibidos: respuesta.events_received });
  } catch (e) {
    console.error("No se pudo contactar con Meta", e.message);
    return res.status(502).json({ ok: false });
  }
};
