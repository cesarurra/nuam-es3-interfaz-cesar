import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hashPassword } from "./auth.js";
import { createStore } from "./nibaldo-store.cjs";

// Adaptadores de almacenamiento de la API. Ambos exponen las mismas funciones
// (findUserByEmail, listRecords, getRecordById, createRecord, updateRecord,
// deleteRecord, appendAudit, listAudit), así app.js no depende del motor.
//
// Ninguno filtra por tenantId: listRecords y listAudit devuelven los datos de
// todos los corredores y app.js aplica el aislamiento según la sesión.

// Columnas tributarias 8 a 37 (montos y factores).
const COLUMNS = Array.from({ length: 30 }, (_, i) => i + 8);

// Datos de demostración. Solo para desarrollo local, no son cuentas reales.
// - Usuarios: dos corredores (tenant-a y tenant-b) para probar el aislamiento
//   y un auditor que puede leer todo el log, pero no detalles ni escrituras.
//   Todos comparten la contraseña de demostración, guardada como hash scrypt.
// - Registros: uno por corredor y una referencia con tenantId "BOLSA", que
//   todos los corredores pueden consultar pero ninguno modificar.
// - Los montos y factores son texto con 8 decimales (BigInt escalado 10^8 al
//   calcular); los factores 8, 9 y 11 suman exactamente 1.00000000.
function buildSeedData() {
  const demoPasswordHash = hashPassword("DemoNuam2026!");

  const users = new Map([
    [
      "cesar@demo.local",
      {
        id: "u-broker-a",
        name: "Corredor A",
        email: "cesar@demo.local",
        role: "broker",
        tenantId: "tenant-a",
        passwordHash: demoPasswordHash
      }
    ],
    [
      "corredor.b@demo.local",
      {
        id: "u-broker-b",
        name: "Corredor B",
        email: "corredor.b@demo.local",
        role: "broker",
        tenantId: "tenant-b",
        passwordHash: demoPasswordHash
      }
    ],
    [
      "auditor@demo.local",
      {
        id: "u-auditor-1",
        name: "Auditor",
        email: "auditor@demo.local",
        role: "auditor",
        tenantId: "tenant-audit",
        passwordHash: demoPasswordHash
      }
    ]
  ]);

  const baseFactors = Object.fromEntries(COLUMNS.map((c) => [c, "0.00000000"]));
  baseFactors[8] = "0.52277431";
  baseFactors[9] = "0.17400052";
  baseFactors[11] = "0.30322517";

  const baseAmounts = Object.fromEntries(COLUMNS.map((c) => [c, "0.00000000"]));
  baseAmounts[8] = "192770580.00000000";
  baseAmounts[9] = "64161878.00000000";
  baseAmounts[11] = "111812860.00000000";
  baseAmounts[25] = "71298705.00000000";
  baseAmounts[30] = "15837333.00000000";

  const records = new Map([
    [
      "rec-a-1",
      {
        id: "rec-a-1",
        tenantId: "tenant-a",
        instrument: "DEMO-CESAR",
        sequence: "1",
        year: "2026",
        market: "Chile",
        origin: "Corredor",
        source: "Manual",
        paymentDate: "2026-11-17",
        registered: false,
        version: 1,
        amounts: { ...baseAmounts },
        factors: { ...baseFactors },
        updatedAt: "2026-11-17T18:00:00.000Z"
      }
    ],
    [
      "rec-b-1",
      {
        id: "rec-b-1",
        tenantId: "tenant-b",
        instrument: "OTRO-CORREDOR",
        sequence: "2",
        year: "2026",
        market: "Perú",
        origin: "Corredor",
        source: "Manual",
        paymentDate: "2026-11-17",
        registered: true,
        version: 1,
        amounts: { ...baseAmounts },
        factors: { ...baseFactors },
        updatedAt: "2026-11-17T18:05:00.000Z"
      }
    ],
    [
      "ref-bolsa-1",
      {
        id: "ref-bolsa-1",
        tenantId: "BOLSA",
        instrument: "REF-BOLSA",
        sequence: "1",
        year: "2026",
        market: "Chile",
        origin: "Bolsa",
        source: "Referencia",
        paymentDate: "2026-11-17",
        registered: true,
        version: 1,
        amounts: { ...baseAmounts },
        factors: { ...baseFactors },
        updatedAt: "2026-11-17T17:00:00.000Z"
      }
    ]
  ]);

  return { users, records };
}

/**
 * Almacén de la demostración, construido sobre createStore (nibaldo-store.cjs).
 *
 * @param {object} [options]
 * @param {string} [options.file] Ruta del archivo JSON. Sin ella, los datos
 *   viven solo en memoria (así lo usan las pruebas). Con ella, se cargan del
 *   archivo al iniciar y se reescriben tras cada transacción.
 *
 * Los usuarios no se guardan en el archivo: se toman siempre de buildSeedData.
 * Los datos de ejemplo de registros solo se usan si el archivo aún no existe.
 */
export function createMemoryStore({ file } = {}) {
  const { users, records } = buildSeedData();
  let snapshot = { records: Object.fromEntries(records), audit: [] };
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    try {
      snapshot = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      // Archivo inexistente: primer arranque, se usan los datos de ejemplo.
      // Cualquier otro error (JSON dañado, permisos) detiene el inicio.
      if (error.code !== "ENOENT") throw error;
    }
    // Se rechaza un archivo con estructura inesperada antes de usarlo.
    if (!snapshot?.records || Array.isArray(snapshot.records) || typeof snapshot.records !== "object" || !Array.isArray(snapshot.audit)) {
      throw new Error("El almacén local tiene un formato inválido.");
    }
  }
  const store = createStore({ ...snapshot, users: Object.fromEntries(users) }, {
    // Escritura atómica: se escribe un archivo temporal nuevo ("wx" falla si
    // ya existe) y luego se renombra sobre el definitivo. Si el proceso se
    // corta a mitad, el archivo anterior queda intacto.
    persist: file ? state => {
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(state), { encoding: "utf8", flag: "wx" });
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
    } : undefined
  });

  return {
    kind: file ? "json-local" : "memory",
    async findUserByEmail(email) {
      return store.read(state => state.users.find(user => user.email === email) || null);
    },
    async listRecords() {
      return store.read(state => state.records);
    },
    async getRecordById(id) {
      return store.read(state => state.records.find(record => record.id === id) || null);
    },
    // Las escrituras de registros y de auditoría son transacciones separadas
    // (ver nota en nibaldo-store.cjs). La validación, la llave duplicada y el
    // control de versión se revisan antes, en app.js.
    async createRecord(record) {
      const id = record.id || `rec-${crypto.randomUUID()}`;
      const saved = { ...record, id };
      store.transaction(state => state.records.set(id, saved));
      return saved;
    },
    async updateRecord(record) {
      store.transaction(state => state.records.set(record.id, { ...record }));
      return record;
    },
    async deleteRecord(id) {
      store.transaction(state => state.records.delete(id));
    },
    // Agrega un evento al final del log; nunca se editan ni borran eventos.
    async appendAudit(event) {
      const entry = {
        id: event.id || `aud-${crypto.randomUUID()}`,
        timestamp: event.timestamp || new Date().toISOString(),
        ...event
      };
      store.transaction(state => state.audit.push(entry));
      return entry;
    },
    async listAudit() {
      return store.read(state => state.audit);
    }
  };
}

/**
 * Adaptador opcional para Firestore, con las mismas funciones que
 * createMemoryStore. No se usa en la demostración (src/server.js usa el
 * almacén JSON) y requiere configuración y verificación aparte.
 *
 * Diferencias a considerar:
 * - listRecords y listAudit leen la colección completa; el filtro por
 *   tenantId sigue haciéndose en app.js.
 * - Cada escritura es independiente: no hay transacción entre el registro
 *   y su evento de auditoría.
 * - Los usuarios se leen de la colección nuam_users, no de buildSeedData.
 */
export function createFirestoreStore(db, {
  recordsCollection = "nuam_records",
  auditCollection = "nuam_audit",
  usersCollection = "nuam_users"
} = {}) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("Se requiere una instancia válida de Firestore.");
  }

  return {
    kind: "firestore",
    async findUserByEmail(email) {
      const snap = await db.collection(usersCollection).where("email", "==", email).limit(1).get();
      if (snap.empty) return null;
      const doc = snap.docs[0];
      return { id: doc.id, ...doc.data() };
    },
    async listRecords() {
      const snap = await db.collection(recordsCollection).get();
      return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    },
    async getRecordById(id) {
      const doc = await db.collection(recordsCollection).doc(id).get();
      if (!doc.exists) return null;
      return { id: doc.id, ...doc.data() };
    },
    async createRecord(record) {
      const id = record.id || `rec-${crypto.randomUUID()}`;
      const payload = { ...record, id };
      await db.collection(recordsCollection).doc(id).set(payload);
      return payload;
    },
    async updateRecord(record) {
      await db.collection(recordsCollection).doc(record.id).set({ ...record }, { merge: false });
      return record;
    },
    async deleteRecord(id) {
      await db.collection(recordsCollection).doc(id).delete();
    },
    async appendAudit(event) {
      const id = event.id || `aud-${crypto.randomUUID()}`;
      const entry = {
        id,
        timestamp: event.timestamp || new Date().toISOString(),
        ...event
      };
      await db.collection(auditCollection).doc(id).set(entry);
      return entry;
    },
    async listAudit() {
      const snap = await db.collection(auditCollection).get();
      return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    }
  };
}
