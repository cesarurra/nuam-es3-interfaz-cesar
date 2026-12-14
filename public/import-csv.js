// Cliente de carga masiva CSV. Valida el archivo en el navegador y lo envía a
// POST /api/import; la validación de cada fila, el tenant y el log los decide
// el servidor.
(function (root) {
  'use strict';
  const MAX_BYTES = 1024 * 1024; // 1 MB, holgado para una carga de demostración
  const columns = Array.from({ length: 30 }, (_, i) => i + 8);

  const header = ['instrumento', 'ejercicio', 'mercado', 'secuencia', 'fecha_pago', 'inscrito',
    ...columns.map(c => `monto_${c}`)];

  // Montos del ejemplo HDU (columnas 8-37); las demás columnas van en 0.
  function hduAmounts() {
    const values = { 8: '192770580', 9: '64161878', 11: '111812860', 25: '71298705', 30: '15837333' };
    return columns.map(c => values[c] || '0');
  }

  // CSV de ejemplo con ";" (formato de Excel en español): dos filas válidas y
  // una con total 8-19 en cero, para mostrar que se rechaza solo esa fila.
  function exampleCsv() {
    const rows = [
      header,
      ['CSV-DEMO-1', '2026', 'Chile', '1', '2026-12-15', 'sí', ...hduAmounts()],
      ['CSV-DEMO-2', '2026', 'Perú', '1', '2026-12-15', 'no', ...hduAmounts()],
      ['CSV-ERROR', '2026', 'Chile', '1', '2026-12-15', 'sí', ...columns.map(() => '0')],
    ];
    return rows.map(r => r.join(';')).join('\r\n') + '\r\n';
  }

  function validateFile(file) {
    if (!file) throw new Error('Selecciona un archivo CSV.');
    if (!/\.csv$/i.test(file.name || '')) throw new Error('El archivo debe tener extensión .csv.');
    if (!file.size) throw new Error('El archivo está vacío.');
    if (file.size > MAX_BYTES) throw new Error('El archivo supera 1 MB.');
    return file;
  }

  // Revisa que la respuesta del servidor tenga la forma esperada antes de
  // mostrarla, para no presentar como éxito una respuesta incompleta.
  function checkResult(data) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    if (!data || !count(data.imported) || !count(data.rejected) || !count(data.total) ||
        !Array.isArray(data.errors) || data.errors.length !== data.rejected ||
        !data.errors.every(e => Number.isSafeInteger(e?.line) && typeof e.error === 'string')) {
      throw new Error('El servidor no entregó un resultado de importación válido. Revisa el listado antes de reintentar.');
    }
    return data;
  }

  function summary(result) {
    const base = `Importación CSV: ${result.imported} de ${result.total} filas guardadas`;
    return result.rejected ? `${base}, ${result.rejected} rechazadas.` : `${base}.`;
  }

  function createImporter(api, getUser) {
    return {
      async importText(csv) {
        if (getUser()?.role !== 'broker') throw new Error('Inicia sesión como corredor para importar calificaciones.');
        if (typeof csv !== 'string' || !csv.trim()) throw new Error('El archivo está vacío.');
        return checkResult(await api.request('/import', { method: 'POST', body: { csv } }));
      },
    };
  }

  const exported = { header, exampleCsv, validateFile, checkResult, summary, createImporter, MAX_BYTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.NuamImportCsv = exported;
})(globalThis);
