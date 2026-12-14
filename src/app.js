// API HTTP del Mantenedor de Calificaciones Tributarias (NUAM, TIHI43).
// Responsabilidades: sesiones y permisos por rol, aislamiento por tenantId,
// validación de calificaciones, cálculo de factores (vía domain.js), CRUD con
// control de versión, importación CSV y registro de cada operación en el log.
// No usa dependencias externas: solo módulos integrados de Node.js.
import http from "node:http";
import crypto from "node:crypto";
import {
  createSessionStore,
  isValidCsrf,
  verifyPassword
} from "./auth.js";
import { createMemoryStore } from "./store.js";
import { calculate, key } from "./domain.js";

const COOKIE_NAME = "nuam_sid";
const SCALE = 100000000n; // 10^8: 8 decimales exactos, igual que domain.js
const COLUMNS = Array.from({ length: 30 }, (_, i) => i + 8);
const VALID_MARKETS = new Set(["Chile", "Perú", "Colombia"]);

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const map = new Map();
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      map.set(key, decodeURIComponent(val));
    }
  }
  return map;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > 2_000_000) {
        reject(new Error("Cuerpo demasiado grande"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function buildCookie(name, value, { maxAgeSec = 28800 } = {}) {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

function clearCookie(name) {
  return `${name}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function sessionUser(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    tenantId: user.tenantId
  };
}

// Convierte el texto decimal recibido por HTTP a BigInt escalado 10^8
// ("unidades"). Más estricto que domain.parseDecimal: exige texto (no número
// JSON, que podría venir ya redondeado), sin ceros a la izquierda, máximo 18
// dígitos enteros y 8 decimales. Con maxOne, además exige valor <= 1 (factores).
function parseDecimalToUnits(value, label, { maxOne = false } = {}) {
  if (typeof value !== "string") {
    throw new Error(`${label} debe enviarse como texto decimal.`);
  }
  const normalized = value.trim().replace(",", ".");
  if (!/^(0|[1-9]\d{0,17})(\.\d{1,8})?$/.test(normalized)) {
    throw new Error(`${label} tiene un formato decimal inválido.`);
  }
  const [intPart, fracPart = ""] = normalized.split(".");
  const units = BigInt(intPart) * SCALE + BigInt(fracPart.padEnd(8, "0"));
  if (maxOne && units > SCALE) {
    throw new Error(`${label} no puede superar 1.`);
  }
  return units;
}

// Inversa de parseDecimalToUnits: BigInt escalado -> texto con 8 decimales.
function formatUnits(units) {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const intPart = abs / SCALE;
  const fracPart = String(abs % SCALE).padStart(8, "0");
  return `${negative ? "-" : ""}${intPart}.${fracPart}`;
}

// Valida los montos 8-37 y delega el cálculo en domain.calculate. Devuelve solo
// los factores calculados 8-33; los 34-37 son manuales y los ingresa el usuario.
function calculateFactorsFromAmounts(rawAmounts) {
  if (!rawAmounts || typeof rawAmounts !== "object" || Array.isArray(rawAmounts)) {
    throw new Error("Debes enviar un objeto amounts válido.");
  }
  const amounts = {};
  for (const col of COLUMNS) {
    amounts[col] = formatUnits(parseDecimalToUnits(rawAmounts[col] ?? "0", `Monto ${col}`));
  }
  const { total, factors, warnings } = calculate(amounts);
  const calculated = Object.fromEntries(COLUMNS.slice(0, 26).map(col => [col, factors[col]]));
  return { total, factors: calculated, warnings };
}

// Valida una calificación antes de guardarla (POST/PUT y cada fila de CSV) y
// devuelve los datos normalizados. Lanza Error con un mensaje para el usuario
// si algo no cumple. Reglas del caso que aplica:
// - montos y factores 8-37 en texto decimal; cada factor entre 0 y 1;
// - total de montos 8-19 mayor que cero (denominador del cálculo);
// - suma de factores 8-16 menor o igual a 1 (aquí se BLOQUEA; en
//   domain.calculate solo se advierte).
// No recibe tenantId: el tenant siempre se toma de la sesión, nunca del cuerpo.
function validateRecordPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Cuerpo JSON inválido.");
  }

  const instrument = String(body.instrument || "").trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,40}$/.test(instrument)) {
    throw new Error("Instrumento inválido.");
  }

  const year = String(body.year || "").trim();
  if (!/^20\d{2}$/.test(year)) {
    throw new Error("Ejercicio inválido (debe estar entre 2000 y 2099).");
  }

  const market = String(body.market || "").trim();
  if (!VALID_MARKETS.has(market)) {
    throw new Error("Mercado inválido.");
  }

  const sequence = String(body.sequence || "").trim();
  if (!/^[1-9]\d{0,5}$/.test(sequence)) {
    throw new Error("Secuencia inválida (entero entre 1 y 999999).");
  }

  const paymentDate = String(body.paymentDate || "").trim();
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate) ||
    !Number.isFinite(Date.parse(paymentDate)) ||
    new Date(paymentDate).toISOString().slice(0, 10) !== paymentDate
  ) {
    throw new Error("Fecha de pago inválida.");
  }

  if (typeof body.registered !== "boolean") {
    throw new Error("Indica si el instrumento está inscrito.");
  }

  if (!body.amounts || typeof body.amounts !== "object" || Array.isArray(body.amounts)) {
    throw new Error("Debes enviar los montos de las columnas 8–37.");
  }

  if (!body.factors || typeof body.factors !== "object" || Array.isArray(body.factors)) {
    throw new Error("Debes enviar los factores de las columnas 8–37.");
  }

  const amounts = {};
  const factorUnitsMap = {};
  const factors = {};

  for (const col of COLUMNS) {
    const amtUnits = parseDecimalToUnits(body.amounts[col] ?? "0", `Monto ${col}`);
    amounts[col] = formatUnits(amtUnits);

    const facUnits = parseDecimalToUnits(body.factors[col] ?? "0.00000000", `Factor ${col}`, {
      maxOne: true
    });
    factorUnitsMap[col] = facUnits;
    factors[col] = formatUnits(facUnits);
  }

  let total8To19 = 0n;
  for (let col = 8; col <= 19; col++) {
    total8To19 += parseDecimalToUnits(amounts[col], `Monto ${col}`);
  }
  if (total8To19 <= 0n) {
    throw new Error("El total de montos 8–19 debe ser mayor que cero.");
  }

  let sum8To16 = 0n;
  for (let col = 8; col <= 16; col++) {
    sum8To16 += factorUnitsMap[col];
  }
  if (sum8To16 > SCALE) {
    throw new Error("La suma de factores 8–16 supera 1.");
  }

  return {
    instrument,
    year,
    market,
    sequence,
    paymentDate,
    registered: body.registered,
    amounts,
    factors
  };
}

// Divide una línea CSV respetando comillas dobles ("" es una comilla literal).
function splitCsvLine(line, delimiter) {
  const fields = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

// Lee el CSV de carga masiva. Formato por fila: instrumento, ejercicio,
// mercado, secuencia, fecha de pago, inscrito, 30 montos (8-37) y,
// opcionalmente, 30 factores. Si no trae factores, se calculan desde los
// montos. Detecta ";" o "," y una fila de encabezado.
// Validación fila por fila: devuelve { rows, errors }. Las filas válidas van en
// rows y las inválidas en errors con su número de línea, sin detener el resto.
// Solo un archivo vacío o sin filas de datos se rechaza completo (lanza Error).
function parseCsvRows(csvText) {
  if (typeof csvText !== "string") {
    throw new Error("Debes enviar contenido CSV en texto.");
  }
  const cleanText = csvText.replace(/^\uFEFF/, "").trim();
  if (!cleanText) {
    throw new Error("El archivo CSV está vacío.");
  }

  const lines = cleanText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    throw new Error("No hay filas válidas en el CSV.");
  }

  const firstLine = lines[0];
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const delimiter = semiCount > commaCount ? ";" : ",";

  const firstFields = splitCsvLine(firstLine, delimiter).map((f) => f.toLowerCase());
  const hasHeader =
    firstFields[0] === "instrument" ||
    firstFields[0] === "instrumento" ||
    firstFields.includes("year") ||
    firstFields.includes("ejercicio");

  const dataLines = hasHeader ? lines.slice(1) : lines;
  if (dataLines.length === 0) {
    throw new Error("El CSV no contiene registros de datos.");
  }

  const rows = [];
  const errors = [];
  dataLines.forEach((line, idx) => {
    const lineNumber = hasHeader ? idx + 2 : idx + 1;
    try {
      rows.push({ lineNumber, payload: parseCsvRecord(splitCsvLine(line, delimiter)) });
    } catch (error) {
      errors.push({ line: lineNumber, status: 400, error: error.message });
    }
  });
  return { rows, errors };
}

// Convierte las columnas de una fila CSV en una calificación validada.
// Lanza Error con el motivo si la fila no cumple las reglas del caso.
function parseCsvRecord(cols) {
    if (cols.length < 6) {
      throw new Error("Faltan columnas obligatorias.");
    }

    const [instrument, year, market, sequence, paymentDate, registeredRaw, ...rest] = cols;
    const regNormalized = String(registeredRaw || "").trim().toLowerCase();
    let registered;
    if (["true", "1", "si", "sí"].includes(regNormalized)) {
      registered = true;
    } else if (["false", "0", "no"].includes(regNormalized)) {
      registered = false;
    } else {
      throw new Error("Valor de inscripción inválido (usa sí/no).");
    }

    const amounts = {};
    const factors = {};

    for (let i = 0; i < COLUMNS.length; i++) {
      const colNum = COLUMNS[i];
      const rawAmt = rest[i];
      if (rawAmt === undefined || rawAmt === "") {
        throw new Error(`Falta el monto de la columna ${colNum}.`);
      }
      amounts[colNum] = rawAmt;

      const rawFac = rest[COLUMNS.length + i];
      if (rawFac !== undefined && rawFac !== "") {
        factors[colNum] = rawFac;
      }
    }

    let computedFactors = factors;
    if (Object.keys(factors).length === 0) {
      computedFactors = calculateFactorsFromAmounts(amounts).factors;
    } else {
      for (const colNum of COLUMNS) {
        if (computedFactors[colNum] === undefined) {
          computedFactors[colNum] = "0.00000000";
        }
      }
    }

    return validateRecordPayload({
      instrument,
      year,
      market,
      sequence,
      paymentDate,
      registered,
      amounts,
      factors: computedFactors
    });
}

function computeSum8To16(record) {
  let sumUnits = 0n;
  for (let col = 8; col <= 16; col++) {
    sumUnits += parseDecimalToUnits(record.factors?.[col] ?? "0.00000000", `Factor ${col}`);
  }
  return formatUnits(sumUnits);
}

// Resumen de un registro para el listado (sin montos ni factores completos).
function toListItem(record) {
  return {
    id: record.id,
    instrument: record.instrument,
    sequence: record.sequence,
    year: record.year,
    market: record.market,
    origin: record.origin,
    source: record.source,
    sum: computeSum8To16(record),
    updatedAt: record.updatedAt
  };
}

export function createApp({
  setupRequired = false,
  store = createMemoryStore(),
  storage = store.kind
} = {}) {
  const sessions = createSessionStore();

  // Registra un evento en el log de auditoría. Se llama después de la operación,
  // en una escritura separada del registro (ver nota en src/nibaldo-store.cjs).
  async function logAudit(entry) {
    await store.appendAudit(entry);
  }

  // Deja en el log un guardado rechazado por validación. Se usa el tenant de la
  // sesión para que el corredor vea sus propios rechazos en /api/audit.
  async function logRejected(session, targetId, operation, error) {
    await logAudit({
      action: "RECORD_REJECTED",
      actorId: session.user.id,
      actorRole: session.user.role,
      tenantId: session.user.tenantId,
      targetId,
      detail: `Guardado rechazado al ${operation}: ${error.message}`
    });
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1:3000");
    const pathname = url.pathname;
    const method = req.method || "GET";
    const cookies = parseCookies(req);
    const session = sessions.get(cookies.get(COOKIE_NAME));

    if (method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, { setupRequired, storage });
    }

    if (method === "POST" && pathname === "/api/login") {
      const body = await readJsonBody(req);
      if (!body || typeof body.email !== "string" || typeof body.password !== "string") {
        return sendJson(res, 400, { error: "Credenciales inválidas." });
      }
      const normalizedEmail = body.email.trim().toLowerCase();
      const user = await store.findUserByEmail(normalizedEmail);
      if (!user || !verifyPassword(body.password, user.passwordHash)) {
        await logAudit({
          action: "LOGIN_FAILED",
          actorId: user ? user.id : null,
          actorRole: user ? user.role : null,
          tenantId: user ? user.tenantId : null,
          targetId: null,
          detail: "Intento de inicio de sesión rechazado."
        });
        return sendJson(res, 401, { error: "Correo o contraseña incorrectos." });
      }
      const created = sessions.create(user);
      await logAudit({
        action: "LOGIN",
        actorId: user.id,
        actorRole: user.role,
        tenantId: user.tenantId,
        targetId: null,
        detail: "Inicio de sesión correcto."
      });
      return sendJson(
        res,
        200,
        {
          user: sessionUser(user),
          csrf: created.csrfToken
        },
        { "Set-Cookie": buildCookie(COOKIE_NAME, created.token) }
      );
    }

    if (!session) {
      return sendJson(res, 401, { error: "No autenticado." });
    }

    if (method === "GET" && pathname === "/api/me") {
      return sendJson(res, 200, {
        user: session.user,
        csrf: session.csrfToken
      });
    }

    if (method === "POST" && pathname === "/api/logout") {
      sessions.destroy(cookies.get(COOKIE_NAME));
      await logAudit({
        action: "LOGOUT",
        actorId: session.user.id,
        actorRole: session.user.role,
        tenantId: session.user.tenantId,
        targetId: null,
        detail: "Cierre de sesión."
      });
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": clearCookie(COOKIE_NAME) }
      );
    }

    // Log de auditoría: el auditor ve todos los eventos; un corredor solo los
    // de su tenant.
    if (method === "GET" && pathname === "/api/audit") {
      const allEvents = await store.listAudit();
      const visibleEvents =
        session.user.role === "auditor"
          ? allEvents
          : allEvents.filter((evt) => evt.tenantId === session.user.tenantId);
      return sendJson(res, 200, visibleEvents);
    }

    // Carga masiva por CSV (solo corredores). Cada fila se valida por separado:
    // las válidas se guardan con el tenant de la sesión y las inválidas o con
    // llave duplicada se informan con su número de línea, sin detener el resto.
    // Cada archivo procesado deja UN evento RECORD_IMPORT en el log con el
    // resumen; un archivo vacío o ilegible deja RECORD_REJECTED.
    // Respuesta: 201 si se guardó al menos una fila; 200 si ninguna.
    if (method === "POST" && pathname === "/api/import") {
      if (session.user.role !== "broker") {
        await logAudit({
          action: "FORBIDDEN",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId: session.user.tenantId,
          targetId: null,
          detail: "Intento de importar CSV sin rol de corredor."
        });
        return sendJson(res, 403, { error: "Solo un corredor puede importar registros." });
      }
      const csrfHeader = req.headers["x-csrf-token"];
      if (!isValidCsrf(session, Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader)) {
        return sendJson(res, 403, { error: "Token CSRF inválido." });
      }

      const contentType = String(req.headers["content-type"] || "");
      let csvText = "";
      if (contentType.includes("application/json")) {
        const body = await readJsonBody(req);
        if (!body || typeof body.csv !== "string") {
          return sendJson(res, 400, { error: "Debes enviar el campo csv como texto." });
        }
        csvText = body.csv;
      } else {
        csvText = await readRawBody(req);
      }

      let parsed;
      try {
        parsed = parseCsvRows(csvText);
      } catch (error) {
        await logRejected(session, null, "importar CSV", error);
        return sendJson(res, 400, { error: error.message });
      }

      const tenantId = session.user.tenantId;
      const existingRecords = await store.listRecords();
      const created = [];
      const errors = [...parsed.errors];

      for (const item of parsed.rows) {
        const duplicate = existingRecords.some(
          (existing) => key(existing) === key({ ...item.payload, tenantId })
        );
        if (duplicate) {
          errors.push({
            line: item.lineNumber,
            status: 409,
            error: `Llave duplicada para ${item.payload.instrument}/${item.payload.sequence}.`
          });
          continue;
        }

        const id = `rec-${crypto.randomUUID()}`;
        const record = await store.createRecord({
          id,
          tenantId,
          ...item.payload,
          origin: "Corredor",
          source: "CSV",
          version: 1,
          updatedAt: new Date().toISOString()
        });
        existingRecords.push(record);
        created.push(record);
      }

      errors.sort((a, b) => a.line - b.line);
      const total = parsed.rows.length + parsed.errors.length;
      await logAudit({
        action: "RECORD_IMPORT",
        actorId: session.user.id,
        actorRole: session.user.role,
        tenantId,
        targetId: null,
        detail: `Importación CSV: ${created.length} de ${total} filas guardadas, ${errors.length} rechazadas` +
          (errors.length ? ` (${errors.length === 1 ? "línea" : "líneas"} ${errors.map((e) => e.line).join(", ")}).` : ".")
      });

      return sendJson(res, created.length > 0 ? 201 : 200, {
        imported: created.length,
        rejected: errors.length,
        total,
        created: created.map(toListItem),
        errors
      });
    }

    if (method === "GET" && pathname === "/api/records") {
      const q = (url.searchParams.get("q") || "").trim().toUpperCase();
      const market = (url.searchParams.get("market") || "").trim();
      const year = (url.searchParams.get("year") || "").trim();

      if (q.length > 40) {
        return sendJson(res, 400, { error: "El filtro de instrumento admite hasta 40 caracteres." });
      }
      if (market && !VALID_MARKETS.has(market)) {
        return sendJson(res, 400, { error: "Mercado inválido." });
      }
      if (year && !/^20\d{2}$/.test(year)) {
        return sendJson(res, 400, { error: "El ejercicio debe ser un año entre 2000 y 2099." });
      }

      // Aislamiento: el almacén devuelve todo, aquí se deja solo lo del tenant
      // de la sesión y las referencias de la Bolsa (lectura para todos).
      const allRecords = await store.listRecords();
      const filtered = allRecords
        .filter((item) => item.tenantId === session.user.tenantId || item.tenantId === "BOLSA")
        .filter((item) => (!q ? true : item.instrument.toUpperCase().includes(q)))
        .filter((item) => (!market ? true : item.market === market))
        .filter((item) => (!year ? true : item.year === year))
        .map(toListItem);

      return sendJson(res, 200, filtered);
    }

    // Cálculo sin guardar: la interfaz lo usa para mostrar factores antes de
    // guardar. No escribe datos ni eventos en el log.
    if (method === "POST" && pathname === "/api/calculate") {
      const csrfHeader = req.headers["x-csrf-token"];
      if (!isValidCsrf(session, Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader)) {
        return sendJson(res, 403, { error: "Token CSRF inválido." });
      }
      const body = await readJsonBody(req);
      if (!body) {
        return sendJson(res, 400, { error: "JSON inválido en la solicitud de cálculo." });
      }
      try {
        const result = calculateFactorsFromAmounts(body.amounts);
        return sendJson(res, 200, result);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    // Crear calificación: rol corredor + CSRF -> validación -> llave duplicada
    // (409) -> guardar con version 1 -> evento RECORD_CREATE en el log.
    if (method === "POST" && pathname === "/api/records") {
      if (session.user.role !== "broker") {
        await logAudit({
          action: "FORBIDDEN",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId: session.user.tenantId,
          targetId: null,
          detail: "Intento de crear registro sin rol de corredor."
        });
        return sendJson(res, 403, { error: "Solo un corredor puede crear registros." });
      }
      const csrfHeader = req.headers["x-csrf-token"];
      if (!isValidCsrf(session, Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader)) {
        return sendJson(res, 403, { error: "Token CSRF inválido." });
      }
      const body = await readJsonBody(req);
      // La validación va aparte para que un rechazo (formato, total 8–19 en cero,
      // suma 8–16 mayor que 1, etc.) quede registrado en el log antes de responder 400.
      let validated;
      try {
        validated = validateRecordPayload(body);
      } catch (error) {
        await logRejected(session, null, "crear", error);
        return sendJson(res, 400, { error: error.message });
      }
      try {
        const tenantId = session.user.tenantId;
        const existingRecords = await store.listRecords();
        const duplicate = existingRecords.some(
          (existing) => key(existing) === key({ ...validated, tenantId })
        );
        if (duplicate) {
          await logAudit({
            action: "CONFLICT",
            actorId: session.user.id,
            actorRole: session.user.role,
            tenantId,
            targetId: null,
            detail: `Llave duplicada para ${validated.instrument}/${validated.sequence}.`
          });
          return sendJson(res, 409, { error: "Ya existe un registro con esa llave para este corredor." });
        }

        const id = `rec-${crypto.randomUUID()}`;
        const createdRecord = await store.createRecord({
          id,
          tenantId,
          ...validated,
          origin: "Corredor",
          source: "Manual",
          version: 1,
          updatedAt: new Date().toISOString()
        });
        await logAudit({
          action: "RECORD_CREATE",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId,
          targetId: id,
          detail: `Creado ${createdRecord.instrument} (${createdRecord.year}/${createdRecord.sequence}) v1.`
        });
        return sendJson(res, 201, createdRecord);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    // Operaciones sobre un registro: GET detalle, PUT actualizar, DELETE eliminar.
    // Orden de controles: existe (404) -> rol auditor no entra (403) -> lectura
    // propia o BOLSA -> escritura solo propia (403) -> CSRF -> versión (409).
    const matchRecord = pathname.match(/^\/api\/records\/([^/]+)$/);
    if (matchRecord) {
      const recordId = matchRecord[1];
      const record = await store.getRecordById(recordId);
      if (!record) {
        return sendJson(res, 404, { error: "Registro no encontrado." });
      }

      if (session.user.role === "auditor") {
        await logAudit({
          action: "FORBIDDEN",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId: session.user.tenantId,
          targetId: recordId,
          detail: "Auditor intentó acceder a detalle/operación financiera."
        });
        return sendJson(res, 403, { error: "El rol auditor no accede a detalle ni escritura financiera." });
      }

      if (method === "GET") {
        if (record.tenantId !== session.user.tenantId && record.tenantId !== "BOLSA") {
          await logAudit({
            action: "FORBIDDEN",
            actorId: session.user.id,
            actorRole: session.user.role,
            tenantId: session.user.tenantId,
            targetId: recordId,
            detail: "Intento de leer registro de otro corredor."
          });
          return sendJson(res, 403, { error: "Sin permiso para consultar este registro." });
        }
        return sendJson(res, 200, record);
      }

      if (record.tenantId !== session.user.tenantId) {
        await logAudit({
          action: "FORBIDDEN",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId: session.user.tenantId,
          targetId: recordId,
          detail: "Intento de modificar o eliminar registro ajeno o de referencia."
        });
        return sendJson(res, 403, { error: "Sin permiso para modificar o eliminar este registro." });
      }

      const csrfHeader = req.headers["x-csrf-token"];
      if (!isValidCsrf(session, Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader)) {
        return sendJson(res, 403, { error: "Token CSRF inválido." });
      }

      // Control optimista de versión: el cliente envía la versión que leyó; si
      // otro usuario guardó antes, no coincide y se responde 409 sin sobrescribir.
      if (method === "PUT") {
        const body = await readJsonBody(req);
        if (!body || !Number.isSafeInteger(body.version) || body.version < 1) {
          return sendJson(res, 400, { error: "Debes indicar la versión vigente del registro." });
        }
        if (body.version !== record.version) {
          await logAudit({
            action: "CONFLICT",
            actorId: session.user.id,
            actorRole: session.user.role,
            tenantId: record.tenantId,
            targetId: recordId,
            detail: `Conflicto de versión en PUT (enviada ${body.version}, vigente ${record.version}).`
          });
          return sendJson(res, 409, { error: "Conflicto de versión: el registro fue modificado." });
        }
        // Igual que en POST: el rechazo por validación se registra en el log.
        let validated;
        try {
          validated = validateRecordPayload(body);
        } catch (error) {
          await logRejected(session, recordId, "actualizar", error);
          return sendJson(res, 400, { error: error.message });
        }
        try {
          const existingRecords = await store.listRecords();
          const duplicate = existingRecords.some(
            (existing) =>
              existing.id !== record.id &&
              key(existing) === key({ ...validated, tenantId: record.tenantId })
          );
          if (duplicate) {
            await logAudit({
              action: "CONFLICT",
              actorId: session.user.id,
              actorRole: session.user.role,
              tenantId: record.tenantId,
              targetId: recordId,
              detail: "Conflicto por llave duplicada al actualizar."
            });
            return sendJson(res, 409, { error: "Ya existe otro registro con esa llave." });
          }

          const nextVersion = record.version + 1;
          const updatedRecord = await store.updateRecord({
            ...record,
            ...validated,
            tenantId: record.tenantId,
            origin: record.origin,
            version: nextVersion,
            updatedAt: new Date().toISOString()
          });
          await logAudit({
            action: "RECORD_UPDATE",
            actorId: session.user.id,
            actorRole: session.user.role,
            tenantId: record.tenantId,
            targetId: recordId,
            detail: `Actualizado ${updatedRecord.instrument} a v${nextVersion}.`
          });
          return sendJson(res, 200, updatedRecord);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }

      if (method === "DELETE") {
        const body = await readJsonBody(req);
        if (!body || !Number.isSafeInteger(body.version) || body.version < 1) {
          return sendJson(res, 400, { error: "Debes indicar la versión vigente para eliminar." });
        }
        if (body.version !== record.version) {
          await logAudit({
            action: "CONFLICT",
            actorId: session.user.id,
            actorRole: session.user.role,
            tenantId: record.tenantId,
            targetId: recordId,
            detail: `Conflicto de versión en DELETE (enviada ${body.version}, vigente ${record.version}).`
          });
          return sendJson(res, 409, { error: "Conflicto de versión: no se puede eliminar con versión antigua." });
        }
        await store.deleteRecord(recordId);
        await logAudit({
          action: "RECORD_DELETE",
          actorId: session.user.id,
          actorRole: session.user.role,
          tenantId: record.tenantId,
          targetId: recordId,
          detail: `Eliminado ${record.instrument} (${record.year}/${record.sequence}).`
        });
        return sendJson(res, 200, { ok: true });
      }
    }

    return sendJson(res, 404, { error: "Ruta no encontrada." });
  }
  return http.createServer((req, res) => {
    handleRequest(req, res).catch(error => {
      console.error(error);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: "No se pudo completar la operación." });
    });
  });
}
