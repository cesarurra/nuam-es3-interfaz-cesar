import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

// Prueba la carga masiva CSV (POST /api/import): validación fila por fila,
// duplicados, aislamiento por tenant, permisos, CSRF y registro en el log.

async function startServer() {
  const server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function login(baseUrl, email) {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "DemoNuam2026!" })
  });
  const { csrf } = await res.json();
  return { csrf, cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}

// 30 montos (columnas 8 a 37) con los valores del ejemplo HDU.
function hduAmounts() {
  const amounts = Array(30).fill("0");
  amounts[0] = "192770580";
  amounts[1] = "64161878";
  amounts[3] = "111812860";
  amounts[17] = "71298705";
  amounts[22] = "15837333";
  return amounts;
}

const header = ["instrumento", "ejercicio", "mercado", "secuencia", "fecha_pago", "inscrito",
  ...Array.from({ length: 30 }, (_, i) => `monto_${i + 8}`)].join(";");
const row = (instrument, sequence, amounts = hduAmounts(), registered = "sí") =>
  [instrument, "2026", "Chile", sequence, "2026-12-15", registered, ...amounts].join(";");

async function postImport(baseUrl, session, csv) {
  return fetch(`${baseUrl}/api/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
    body: JSON.stringify({ csv })
  });
}

test("carga CSV guarda filas válidas y rechaza inválidas o duplicadas con su línea", async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const a = await login(baseUrl, "cesar@demo.local");

  const csv = [
    header,
    row("CSV-UNO", "1"),                        // línea 2: válida
    row("CSV-DOS", "2"),                        // línea 3: válida
    row("CSV-CERO", "3", Array(30).fill("0")),  // línea 4: total 8-19 en cero
    row("CSV-MAL", "4", hduAmounts(), "quizás"), // línea 5: inscripción inválida
    row("DEMO-CESAR", "1")                      // línea 6: llave ya existente
  ].join("\n");

  const res = await postImport(baseUrl, a, csv);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.imported, 2);
  assert.equal(body.rejected, 3);
  assert.equal(body.total, 5);
  assert.deepEqual(body.created.map((r) => r.instrument), ["CSV-UNO", "CSV-DOS"]);
  assert.deepEqual(body.errors.map((e) => [e.line, e.status]), [[4, 400], [5, 400], [6, 409]]);
  assert.match(body.errors[0].error, /total de los montos/);

  // Los factores se calcularon con aritmética exacta desde los montos.
  const created = await (await fetch(`${baseUrl}/api/records/${body.created[0].id}`, { headers: { Cookie: a.cookie } })).json();
  assert.equal(created.source, "CSV");
  assert.equal(created.tenantId, "tenant-a");
  assert.equal(created.factors[8], "0.52277431");
  assert.equal(created.factors[9], "0.17400052");
  assert.equal(created.factors[11], "0.30322517");

  // Log: un evento RECORD_IMPORT con el resumen y las líneas rechazadas.
  const events = await (await fetch(`${baseUrl}/api/audit`, { headers: { Cookie: a.cookie } })).json();
  const imports = events.filter((e) => e.action === "RECORD_IMPORT");
  assert.equal(imports.length, 1);
  assert.equal(imports[0].tenantId, "tenant-a");
  assert.match(imports[0].detail, /2 de 5 filas guardadas, 3 rechazadas \(líneas 4, 5, 6\)/);

  // Aislamiento: el corredor B no ve lo importado por A.
  const b = await login(baseUrl, "corredor.b@demo.local");
  const listB = await (await fetch(`${baseUrl}/api/records`, { headers: { Cookie: b.cookie } })).json();
  assert.ok(!listB.some((r) => r.instrument.startsWith("CSV-")));
});

test("carga CSV sin filas válidas responde 200 y no guarda nada", async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const a = await login(baseUrl, "cesar@demo.local");
  const res = await postImport(baseUrl, a, [header, row("CSV-CERO", "1", Array(30).fill("0"))].join("\n"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.imported, 0);
  assert.equal(body.errors.length, 1);
  const list = await (await fetch(`${baseUrl}/api/records`, { headers: { Cookie: a.cookie } })).json();
  assert.ok(!list.some((r) => r.instrument === "CSV-CERO"));
});

test("carga CSV rechaza archivo vacío, exige CSRF y rol corredor", async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const a = await login(baseUrl, "cesar@demo.local");

  // Archivo solo con encabezado: 400 y evento RECORD_REJECTED.
  const empty = await postImport(baseUrl, a, header);
  assert.equal(empty.status, 400);
  const events = await (await fetch(`${baseUrl}/api/audit`, { headers: { Cookie: a.cookie } })).json();
  assert.ok(events.some((e) => e.action === "RECORD_REJECTED" && /importar CSV/.test(e.detail)));

  // Sin token CSRF: 403.
  const noCsrf = await postImport(baseUrl, { ...a, csrf: "" }, [header, row("CSV-X", "1")].join("\n"));
  assert.equal(noCsrf.status, 403);

  // El auditor no puede importar: 403.
  const aud = await login(baseUrl, "auditor@demo.local");
  const forbidden = await postImport(baseUrl, aud, [header, row("CSV-X", "1")].join("\n"));
  assert.equal(forbidden.status, 403);
});
