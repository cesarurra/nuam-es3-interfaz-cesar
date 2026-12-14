# Mantenedor de Calificaciones Tributarias para corredores de Nuam

Proyecto Integrado (TIHI43), ES3.

- **Grupo:** 2
- **Integrantes:** César Andrés Urra Zambrano, Nibaldo Zepeda, Ignacio Rivera

## Qué hace

La aplicación permite a corredores consultar y filtrar calificaciones tributarias, ingresar montos y factores, solicitar su cálculo y gestionar registros.
El flujo contempla iniciar sesión, revisar el listado, completar o editar una calificación, guardarla y dejar cada operación registrada en el log de auditoría.
Esta rama integra la interfaz (César), la API con sesiones, permisos, CRUD, CSV y auditoría (Ignacio) y el cálculo decimal exacto y almacenamiento (Nibaldo). También permite la carga masiva de calificaciones desde un archivo CSV.

## Requisitos

- **Sistema operativo:** Windows, macOS o Linux compatible con Node.js.
- **Lenguaje y versión:** Node.js 22 o posterior.
- **Base de datos:** No se requiere para la demostración. La API guarda calificaciones y eventos de auditoría en un archivo JSON local (`data/nuam-demo.json`, excluido de Git). El adaptador Firestore (`createFirestoreStore` en `src/store.js`) requiere configuración y verificación aparte.
- **Otras herramientas:** Git y un navegador moderno.

## Instalación paso a paso

1. Clonar el repositorio:

   ```sh
   git clone https://github.com/cesarurra/nuam-es3-interfaz-cesar.git
   ```

2. Entrar a la carpeta:

   ```sh
   cd nuam-es3-interfaz-cesar
   ```

3. Verificar Node.js:

   ```sh
   node --version
   ```

   Debe ser la versión 22 o posterior. No es necesario instalar paquetes: el proyecto usa módulos integrados de Node.js.

4. Crear una base de datos: no aplica. El archivo JSON local se crea automáticamente al iniciar la API.

5. Configurar variables: no se necesita un archivo `.env`. Valores por defecto: API en el puerto `3000`, interfaz en el `3001` reenviando `/api/*` a `http://127.0.0.1:3000`, datos en `data/nuam-demo.json`. Para cambiarlos, define antes de iniciar cada servidor:

   - `API_PORT`: puerto de la API.
   - `API_ORIGIN`: dirección de la API que usará la interfaz, por ejemplo `http://127.0.0.1:PUERTO`.
   - `NUAM_DATA_FILE`: ruta del archivo JSON, útil para aislar pruebas.

   En PowerShell:

   ```powershell
   $env:API_ORIGIN = "http://127.0.0.1:PUERTO"
   ```

   En macOS o Linux:

   ```sh
   export API_ORIGIN=http://127.0.0.1:PUERTO
   ```

   No guardes contraseñas ni llaves reales en el repositorio.

6. Cargar datos de ejemplo: al iniciar la API por primera vez se cargan registros de demostración (corredor A, corredor B y una referencia Bolsa) y cuentas locales de demostración, definidas en `buildSeedData` de [`src/store.js`](./src/store.js). El botón **Usar montos HDU** rellena montos de ejemplo en el formulario; no crea ni guarda registros.

## Cómo ejecutar

Abrir dos terminales en la raíz del repositorio.

En la primera, iniciar la API:

```sh
npm run start:api
```

En la segunda, iniciar la interfaz:

```sh
npm start
```

Abre [http://127.0.0.1:3001/#acceso](http://127.0.0.1:3001/#acceso) e inicia sesión con una cuenta de demostración. Ctrl+C detiene cada servidor. Si se reinicia la API, recarga la página e inicia sesión de nuevo. Usa una sola instancia de la API por archivo de datos.

## Cómo ejecutar las pruebas

```sh
npm test
npm run check
```

`npm test` ejecuta las pruebas del cliente de la interfaz (con respuestas simuladas) y las pruebas de la API: autenticación, permisos, CRUD, cálculo, auditoría y recarga del archivo local. `npm run check` revisa la sintaxis de JavaScript. Los resultados y límites de verificación están en [`docs/AVANCES.md`](./docs/AVANCES.md); los recorridos manuales en navegador, en [`docs/PRUEBAS_MANUALES_CESAR.md`](./docs/PRUEBAS_MANUALES_CESAR.md).

## Estructura del repositorio

- `public/`: interfaz web, estilos y clientes de API (`import-csv.js`: carga masiva CSV).
- `server.js`: servidor local de la interfaz y proxy de desarrollo para `/api/*`.
- `src/`: API (`app.js`, `server.js`), sesiones y contraseñas (`auth.js`), cálculo y reglas del dominio (`domain.js`) y almacenamiento (`store.js`, `nibaldo-store.cjs`).
- `tests/`: pruebas automatizadas de la interfaz y de la API.
- `docs/`: contrato de API, bitácora y evidencias/pendientes de pruebas manuales.

## Decisiones del caso

- **Aritmética:** montos y factores se manejan como texto y se calculan con `BigInt` escalado a 10^8 (8 decimales exactos, sin `parseFloat`). Los factores se redondean mitad hacia arriba.
- **Suma de factores:** se valida sobre las columnas 8–16 y no puede superar 1; el total usado como denominador del cálculo suma los montos de las columnas 8–19. Al calcular solo se advierte; al guardar se rechaza y el rechazo queda en el log.
- **Filas inválidas en un CSV:** la carga masiva (tarjeta **Carga masiva CSV** del listado, que usa `POST /api/import`) valida fila por fila: guarda las filas válidas y rechaza solo las inválidas o con llave duplicada, informando el número de línea y el motivo de cada una. Cada archivo deja un evento `RECORD_IMPORT` en el log con el resumen. Un archivo vacío o sin filas de datos se rechaza completo. El botón **Descargar CSV de ejemplo** genera un archivo con 2 filas válidas y 1 con error intencional. Incorporado en esta entrega (Sprint 4).
- **Llave de una calificación:** `tenantId`, ejercicio, mercado, instrumento y secuencia.
- **Aislamiento:** cada corredor solo ve y modifica registros de su `tenantId`; las referencias Bolsa son de solo lectura para todos.
- **Factores 34–37:** se ingresan manualmente y no se calculan con la fórmula de las columnas 8–33.

## Problemas frecuentes

- **“El servidor de autenticación no está disponible”:** inicia la API con `npm run start:api` o configura `API_ORIGIN` con su puerto local antes de ejecutar `npm start`.
- **Error por versión de Node.js:** instala Node.js 22 o posterior y vuelve a ejecutar el comando.
- **“El almacén local tiene un formato inválido”:** el archivo de datos está dañado; bórralo o usa otro con `NUAM_DATA_FILE`.
- **Sesión perdida tras reiniciar la API:** las sesiones viven en memoria; recarga la página e inicia sesión de nuevo.

## Equipo

- **César Andrés Urra Zambrano:** interfaz, navegación, consumo de la API y pruebas guiadas de interfaz. [Historial de la interfaz](https://github.com/cesarurra/nuam-es3-interfaz-cesar/commits/1ef3418).
- **Ignacio Rivera:** servidor, autenticación, permisos, operaciones, CSV, auditoría y adaptador Firestore. [Rama de Ignacio](https://github.com/cesarurra/nuam-es3-interfaz-cesar/commits/ignacio/backend/).
- **Nibaldo Zepeda:** dominio, reglas tributarias, cálculo decimal y almacén transaccional en memoria. [Rama de Nibaldo](https://github.com/cesarurra/nuam-es3-interfaz-cesar/commits/nibaldo/datos/).

El desarrollo usó asistencia de IA (ChatGPT/Codex y Claude Code), declarada en los commits y en [`docs/AVANCES.md`](./docs/AVANCES.md). Los historiales originales de cada integrante se conservan en sus ramas.
