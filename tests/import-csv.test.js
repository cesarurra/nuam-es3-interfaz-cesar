const { test } = require('node:test');
const assert = require('node:assert/strict');
const { header, exampleCsv, validateFile, checkResult, summary, createImporter } = require('../public/import-csv');

const broker = { id: 'a', role: 'broker', tenantId: 'A' };
const okResult = { imported: 2, rejected: 1, total: 3, created: [], errors: [{ line: 4, status: 400, error: 'Total cero.' }] };

test('I01: el CSV de ejemplo trae encabezado, 30 montos por fila y 3 filas de datos', () => {
  const lines = exampleCsv().trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.equal(lines[0], header.join(';'));
  for (const line of lines) assert.equal(line.split(';').length, 36);
  assert.match(lines[1], /^CSV-DEMO-1;2026;Chile;1;2026-12-15;sí;192770580;64161878;0;111812860;/);
  assert.match(lines[3], /^CSV-ERROR;/);
});

test('I02: el archivo debe ser .csv, no vacío y de hasta 1 MB', () => {
  assert.throws(() => validateFile(undefined), /Selecciona/);
  assert.throws(() => validateFile({ name: 'datos.xlsx', size: 10 }), /\.csv/);
  assert.throws(() => validateFile({ name: 'datos.csv', size: 0 }), /vacío/);
  assert.throws(() => validateFile({ name: 'datos.csv', size: 2 * 1024 * 1024 }), /1 MB/);
  assert.ok(validateFile({ name: 'DATOS.CSV', size: 10 }));
});

test('I03: importar envía POST /import con el texto; solo corredores', async () => {
  let call;
  const importer = createImporter({ request: async (...args) => { call = args; return okResult; } }, () => broker);
  const result = await importer.importText('a;b\n1;2');
  assert.equal(call[0], '/import');
  assert.equal(call[1].method, 'POST');
  assert.deepEqual(call[1].body, { csv: 'a;b\n1;2' });
  assert.equal(result.imported, 2);
  const blocked = createImporter({ request: () => assert.fail('No debe invocarse') }, () => ({ role: 'auditor' }));
  await assert.rejects(blocked.importText('x'), /corredor/);
  await assert.rejects(createImporter({ request: () => assert.fail() }, () => broker).importText('  '), /vacío/);
});

test('I04: respuesta incompleta o inconsistente no se presenta como éxito', () => {
  for (const bad of [null, {}, { ...okResult, imported: -1 }, { ...okResult, errors: [] }, { ...okResult, errors: [{ line: '4', error: 'x' }] }]) {
    assert.throws(() => checkResult(bad), /resultado de importación válido/);
  }
  assert.equal(checkResult(okResult), okResult);
});

test('I05: el resumen informa guardadas y rechazadas', () => {
  assert.equal(summary(okResult), 'Importación CSV: 2 de 3 filas guardadas, 1 rechazadas.');
  assert.equal(summary({ imported: 1, rejected: 0, total: 1 }), 'Importación CSV: 1 de 1 filas guardadas.');
});

test('I06: el CSV de ejemplo, enviado a la API real, guarda 2 filas y rechaza la línea 4', async (t) => {
  const { createApp } = await import('../src/app.js');
  const server = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'cesar@demo.local', password: 'DemoNuam2026!' }) });
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = { request: async (route, options) => {
    const res = await fetch(`${base}/api${route}`, { method: options.method, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf }, body: JSON.stringify(options.body) });
    return res.json();
  } };
  const result = await createImporter(api, () => broker).importText(exampleCsv());
  assert.equal(result.imported, 2);
  assert.deepEqual(result.errors.map(e => e.line), [4]);
});
