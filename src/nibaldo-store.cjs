/**
 * Módulo de Persistencia y Almacenamiento - NUAM
 * Responsable: Nibaldo Zepeda
 * Etapa N4: Capa de persistencia en memoria con transacciones.
 *
 * Este almacén NO filtra por tenantId: guarda y devuelve los datos de todos
 * los corredores. El aislamiento multi-tenant se aplica en la API
 * (src/app.js), que filtra por session.user.tenantId en cada consulta y
 * operación, y en la llave de negocio (domain.key), que incluye el tenantId.
 */

/**
 * Crea el almacén en memoria usado en desarrollo, pruebas y demostración.
 *
 * @param {object} initialData  Estado inicial: { users, records, audit }, con
 *   users y records como objetos { id: valor } y audit como arreglo.
 * @param {object} options
 * @param {(state: {records: object, audit: object[]}) => void} [options.persist]
 *   Función opcional que guarda el estado (src/store.js la usa para escribir
 *   el archivo JSON). Si lanza un error, la transacción no se aplica.
 */
function createStore(initialData = {}, { persist } = {}) {
  // Usuarios de respaldo solo para usar este módulo de forma aislada. En la
  // aplicación nunca se usan: src/store.js siempre entrega sus propios usuarios
  // de demostración. Sus passwordHash ('...') son marcadores y no permiten
  // iniciar sesión.
  const users = new Map(Object.entries(initialData.users || {
    'cesar@demo.local': { id: 'u1', name: 'César Urra', role: 'broker', tenantId: '96855000-1', passwordHash: '...' },
    'corredor.b@demo.local': { id: 'u2', name: 'Corredor B', role: 'broker', tenantId: '99999999-9', passwordHash: '...' },
    'auditor@demo.local': { id: 'u3', name: 'Auditor General', role: 'auditor', tenantId: 'SYSTEM', passwordHash: '...' }
  }));

  const records = new Map(Object.entries(initialData.records || {}));
  const auditLogs = [...(initialData.audit || [])];

  return {
    kind: 'memory-store',
    
    // Lectura: entrega copias de los arreglos al callback, para que quien lee
    // no pueda modificar el estado interno por accidente.
    read(callback) {
      return callback({
        users: Array.from(users.values()),
        records: Array.from(records.values()),
        audit: [...auditLogs]
      });
    },

    // Transacción: mutatorFn trabaja sobre una copia (borrador) de registros y
    // log. Solo si mutatorFn y persist terminan sin error, el borrador
    // reemplaza al estado oficial; si algo falla, el estado queda intacto.
    //
    // Importante: cada llamada es atómica por sí sola, pero la API guarda el
    // registro y su evento de auditoría en DOS transacciones separadas
    // (createRecord/updateRecord/deleteRecord y luego appendAudit). Si la
    // segunda fallara, el cambio quedaría guardado sin su evento en el log.
    transaction(mutatorFn) {
      const draftState = {
        records: new Map(records),
        audit: [...auditLogs]
      };

      try {
        const result = mutatorFn(draftState);
        // Se persiste ANTES de aplicar en memoria: si escribir el archivo falla,
        // no queda en memoria un estado que no se pudo guardar.
        persist?.({ records: Object.fromEntries(draftState.records), audit: draftState.audit });
        
        // Todo salió bien: el borrador pasa a ser el estado oficial.
        records.clear();
        for (const [k, v] of draftState.records.entries()) {
          records.set(k, v);
        }
        
        auditLogs.length = 0;
        auditLogs.push(...draftState.audit);

        return result;
      } catch (err) {
        // Rollback: no hace falta deshacer nada, porque el borrador nunca se
        // aplicó al estado oficial. Solo se propaga el error.
        throw err;
      }
    },

    close() {
      // Sin recursos que liberar en memoria; se mantiene por compatibilidad
      // con adaptadores que sí los tengan.
    }
  };
}

module.exports = {
  createStore
};
