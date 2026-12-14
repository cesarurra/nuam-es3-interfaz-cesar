import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

// Prueba que los guardados rechazados por validación (crear y actualizar)
// quedan registrados en el log como RECORD_REJECTED y no modifican datos.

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

function zeros() {
  return Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 8, "0.00000000"]));
}

function payload(overrides = {}) {
  const amounts = zeros();
  amounts[8] = "100.00000000";
  const factors = zeros();
  factors[8] = "1.00000000";
  return {
    instrument: "REJ-TEST",
    year: "2026",
    market: "Chile",
    sequence: "9",
    paymentDate: "2026-11-17",
    registered: true,
    amounts,
    factors,
    ...overrides
  };
}

test("log registra guardados rechazados por validación al crear y actualizar", async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const a = await login(baseUrl, "cesar@demo.local");
  const headers = { "Content-Type": "application/json", Cookie: a.cookie, "X-CSRF-Token": a.csrf };

  // Crear con suma de factores 8–16 = 1.00000001 (supera 1) -> 400 y evento.
  const overSum = zeros();
  overSum[8] = "0.50000000";
  overSum[9] = "0.50000001";
  const rejectedCreate = await fetch(`${baseUrl}/api/records`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload({ factors: overSum }))
  });
  assert.equal(rejectedCreate.status, 400);
  assert.match((await rejectedCreate.json()).error, /suma de factores 8–16/);

  // El registro rechazado no se guardó.
  const list = await (await fetch(`${baseUrl}/api/records`, { headers: { Cookie: a.cookie } })).json();
  assert.ok(!list.some((r) => r.instrument === "REJ-TEST"));

  // Crear uno válido y luego intentar actualizarlo con total 8–19 en cero -> 400 y evento.
  const created = await (await fetch(`${baseUrl}/api/records`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload())
  })).json();
  const rejectedUpdate = await fetch(`${baseUrl}/api/records/${created.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ ...payload({ amounts: zeros(), factors: zeros() }), version: created.version })
  });
  assert.equal(rejectedUpdate.status, 400);

  // La versión no cambió tras el rechazo.
  const detail = await (await fetch(`${baseUrl}/api/records/${created.id}`, { headers: { Cookie: a.cookie } })).json();
  assert.equal(detail.version, created.version);

  const events = await (await fetch(`${baseUrl}/api/audit`, { headers: { Cookie: a.cookie } })).json();
  const rejected = events.filter((e) => e.action === "RECORD_REJECTED");
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every((e) => e.tenantId === "tenant-a" && e.actorId === "u-broker-a"));
  assert.ok(rejected.some((e) => e.targetId === null && /al crear: La suma de factores 8–16 supera 1/.test(e.detail)));
  assert.ok(rejected.some((e) => e.targetId === created.id && /al actualizar: El total de montos 8–19/.test(e.detail)));

  // Aislamiento: el corredor B no ve los rechazos del corredor A.
  const b = await login(baseUrl, "corredor.b@demo.local");
  const eventsB = await (await fetch(`${baseUrl}/api/audit`, { headers: { Cookie: b.cookie } })).json();
  assert.ok(!eventsB.some((e) => e.action === "RECORD_REJECTED"));
});
