/**
 * Módulo de Dominio y Cálculo Tributario - NUAM
 * Responsable: Nibaldo Zepeda
 * Etapa N1: Definición de estructura, rangos de factores y llave de negocio.
 * Etapa N2: Representación decimal exacta (BigInt escalado 10^8) y validaciones.
 * Etapa N3: Motor de cálculo financiero y validación de regla suma <= 1.0.
 *
 * Todo valor decimal se representa como BigInt escalado por 10^8: el texto
 * "1.5" se guarda como 150000000n. Así se evitan los errores de redondeo de
 * los números de punto flotante (no se usa parseFloat ni Number).
 */

// Rango completo de columnas tributarias según estándar DJ1948 / NUAM (30 claves)
const FACTOR_KEYS = Array.from({ length: 30 }, (_, i) => String(i + 8)); // '8' a '37'
const SUM_RULE_KEYS = ['8', '9', '10', '11', '12', '13', '14', '15', '16']; // Regla suma <= 1.0 (ver calculate)
const DENOMINATOR_KEYS = Array.from({ length: 12 }, (_, i) => String(i + 8)); // '8' a '19': suman el total (denominador)
const MANUAL_FACTOR_KEYS = ['34', '35', '36', '37']; // Factores ingresados manualmente

// Constantes de precisión financiera (8 decimales exactos sin punto flotante)
const SCALE_DECIMALS = 8;
const SCALE_FACTOR = 100000000n; // 10^8

class DomainError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
  }
}

/**
 * Convierte un valor numérico o texto en BigInt escalado por 10^8.
 * Ejemplo: "192770580" -> 19277058000000000n; "0,5" -> 50000000n.
 * Vacío, null o undefined se interpretan como 0. Acepta coma o punto
 * decimal, solo valores no negativos y como máximo 8 decimales; si no
 * cumple, lanza DomainError (400).
 *
 * Nota: src/app.js tiene su propio lector (parseDecimalToUnits) con reglas
 * más estrictas para la entrada HTTP; ambos producen la misma escala 10^8.
 */
function parseDecimal(raw, fieldName = 'valor') {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return 0n;
  }

  const str = String(raw).trim().replace(',', '.');

  if (!/^\d+(\.\d{1,8})?$/.test(str)) {
    throw new DomainError(
      `Formato decimal inválido en ${fieldName}: "${raw}". Debe ser no negativo con máximo 8 decimales.`,
      400
    );
  }

  const [intPart, fracPart = ''] = str.split('.');
  const paddedFrac = fracPart.padEnd(SCALE_DECIMALS, '0');
  return BigInt(intPart) * SCALE_FACTOR + BigInt(paddedFrac);
}

/**
 * Formatea un BigInt escalado a su representación canónica de texto con 8 decimales.
 * Ejemplo: 50000000n -> "0.50000000". Es la inversa de parseDecimal.
 */
function formatDecimal(scaledBigInt) {
  if (typeof scaledBigInt !== 'bigint' || scaledBigInt < 0n) {
    throw new DomainError('Valor interno inválido para formateo decimal.', 500);
  }
  const intPart = scaledBigInt / SCALE_FACTOR;
  const fracPart = (scaledBigInt % SCALE_FACTOR).toString().padStart(SCALE_DECIMALS, '0');
  return `${intPart.toString()}.${fracPart}`;
}

/**
 * Valida que un factor individual esté entre 0 y 1 inclusive.
 * Devuelve el factor como BigInt escalado.
 */
function validateSingleFactor(raw, keyName) {
  const scaled = parseDecimal(raw, `Factor ${keyName}`);
  if (scaled < 0n || scaled > SCALE_FACTOR) {
    throw new DomainError(
      `El Factor ${keyName} (${formatDecimal(scaled)}) debe estar entre 0.00000000 y 1.00000000.`,
      400
    );
  }
  return scaled;
}

/**
 * Motor de Cálculo Principal (Etapa N3)
 * Recibe un objeto de montos { '8': '192770580', ... } y, opcionalmente, los
 * factores manuales 34-37 ya ingresados.
 * Retorna { total, factors, sum, warnings }, todo como texto con 8 decimales:
 * - total: suma de montos 8-19 (denominador).
 * - factors: factores 8-33 calculados como monto / total; 34-37 manuales.
 * - sum: suma de los factores 8-16.
 * - warnings: avisos para mostrar en la interfaz.
 *
 * Regla suma 8-16 <= 1: aquí SOLO se advierte (warnings), para que el usuario
 * vea el resultado y pueda corregir. El bloqueo real ocurre al guardar, en
 * validateRecordPayload de src/app.js, que responde 400 y deja el rechazo en
 * el log (RECORD_REJECTED).
 */
function calculate(amountsObj, existingManualFactors = {}) {
  if (!amountsObj || typeof amountsObj !== 'object') {
    throw new DomainError('Se requiere un objeto de montos válidos para el cálculo.', 400);
  }

  // 1. Parsear los 30 montos 8-37
  const amounts = {};
  for (const k of FACTOR_KEYS) {
    amounts[k] = parseDecimal(amountsObj[k], `Monto ${k}`);
  }

  // 2. Sumar montos 8-19 para obtener el denominador (total)
  let totalScaled = 0n;
  for (const k of DENOMINATOR_KEYS) {
    totalScaled += amounts[k];
  }

  if (totalScaled <= 0n) {
    throw new DomainError('El total de los montos (columnas 8 a 19) no puede ser cero para realizar el cálculo.', 400);
  }

  const factors = {};
  const warnings = [];

  // 3. Calcular factores 8-33 (monto / total con redondeo mitad hacia arriba a 8 decimales)
  for (let i = 8; i <= 33; i++) {
    const keyStr = String(i);
    const m = amounts[keyStr];
    // División con redondeo half-up a 8 decimales, solo con enteros:
    // se calcula el DOBLE del cociente (truncado), se suma 1 y se divide por 2.
    // Equivale a redondear m / total a 8 decimales, subiendo cuando la parte
    // descartada es la mitad o más. Ej.: 1/3 -> 0.33333333; 2/3 -> 0.66666667.
    const numerator = m * SCALE_FACTOR * 2n;
    const quotient = numerator / totalScaled;
    const rounded = (quotient + 1n) / 2n;
    factors[keyStr] = formatDecimal(rounded);
  }

  // 4. Factores 34-37: no se calculan; se validan (0 a 1) si vienen y si no
  //    quedan en cero.
  for (const k of MANUAL_FACTOR_KEYS) {
    if (existingManualFactors[k] !== undefined) {
      const validated = validateSingleFactor(existingManualFactors[k], k);
      factors[k] = formatDecimal(validated);
    } else {
      factors[k] = '0.00000000';
    }
  }

  // 5. Sumar factores 8-16 para validar la regla de negocio (<= 1.0)
  let sumRuleScaled = 0n;
  for (const k of SUM_RULE_KEYS) {
    sumRuleScaled += parseDecimal(factors[k], `Factor calculado ${k}`);
  }

  const sumFormatted = formatDecimal(sumRuleScaled);

  if (sumRuleScaled > SCALE_FACTOR) {
    warnings.push(`Advertencia: La suma de los factores 8 a 16 es ${sumFormatted}, lo cual excede el límite permitido de 1.00000000.`);
  }

  return {
    total: formatDecimal(totalScaled),
    sum: sumFormatted,
    factors,
    warnings
  };
}

/**
 * Genera la llave de negocio única para aislamiento Multi-tenant.
 * Formato: "tenantId|año|MERCADO|INSTRUMENTO|secuencia". Como incluye el
 * tenantId, dos corredores pueden tener una calificación con los mismos
 * datos sin chocar; app.js la usa para detectar duplicados (409).
 */
function key(record) {
  if (!record || !record.tenantId) {
    throw new DomainError('El registro debe incluir tenantId válido.', 400);
  }
  const tenant = String(record.tenantId).trim();
  const year = String(record.year || '').trim();
  const market = String(record.market || '').trim().toUpperCase();
  const instrument = String(record.instrument || '').trim().toUpperCase();
  const sequence = String(record.sequence || '').trim();

  if (!year || !market || !instrument || !sequence) {
    throw new DomainError('Faltan campos obligatorios para construir la llave de negocio.', 400);
  }

  return `${tenant}|${year}|${market}|${instrument}|${sequence}`;
}

module.exports = {
  FACTOR_KEYS,
  SUM_RULE_KEYS,
  DENOMINATOR_KEYS,
  MANUAL_FACTOR_KEYS,
  SCALE_FACTOR,
  DomainError,
  parseDecimal,
  formatDecimal,
  validateSingleFactor,
  calculate,
  key
};