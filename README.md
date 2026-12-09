# MICHOKS · API REST de la licorería

> **RDA 3:** resumen en español de lo que se hizo y se corrigió, con enlaces → [CAMBIOS-RDA3.md](CAMBIOS-RDA3.md)

API REST en **Node.js 22 + Express 5 + PostgreSQL + Prisma 6** con arquitectura **MVC**. La consume el frontend
**Vue 3** ([repositorio](https://github.com/Brayton230406/Frontend)).

| Recurso | Enlace |
|---|---|
| API en producción (Render) | https://michoks-web.onrender.com/api/v1 |
| Estado de la API y la base | https://michoks-web.onrender.com/api/v1/salud |
| Tienda y panel (Vue en Render) | https://michoks-frontend.onrender.com |
| Informe RDA 3 (PDF) | [Frontend/docs/RDA3-MICHOKS.pdf](https://github.com/Brayton230406/Frontend/blob/main/docs/RDA3-MICHOKS.pdf) |

## Contenido

1. [Arquitectura MVC](#arquitectura-mvc)
2. [Instalación y ejecución](#instalación-y-ejecución)
3. [Variables de entorno](#variables-de-entorno)
4. [Persistencia: Prisma, modelos, consultas y migraciones](#persistencia-prisma-modelos-consultas-y-migraciones)
5. [Autenticación JWT y roles](#autenticación-jwt-y-roles)
6. [Contrato HTTP y endpoints](#contrato-http-y-endpoints)
7. [Seguridad (OWASP Top 10)](#seguridad-owasp-top-10)
8. [Registro de errores y monitoreo](#registro-de-errores-y-monitoreo)
9. [Pruebas y análisis estático](#pruebas-y-análisis-estático)
10. [Despliegue en Render](#despliegue-en-render)

## Arquitectura MVC

```mermaid
flowchart LR
  C[Cliente Vue 3] -- "HTTPS + JSON + JWT" --> R[Rutas<br/>server/routes]
  R --> M1[Middleware<br/>CORS · helmet · límite · requireAuth · requireRole]
  M1 --> CT[Controladores<br/>server/controllers]
  CT --> MO[Modelos<br/>server/models]
  MO --> RE[Repositorios<br/>server/repositories]
  RE --> DB[(PostgreSQL<br/>esquemas michoks y michoks_ext)]
  CT -. error .-> E[errorHandler<br/>server/middleware/errors.js]
```

| Capa | Carpeta | Responsabilidad |
|---|---|---|
| Rutas | `server/routes/*.routes.js` | Asocian método HTTP + URL con middleware y controlador. No contienen lógica ni SQL. |
| Middleware | `server/middleware/` | `cors.js` (lista exacta de orígenes), `auth.js` (`requireAuth`, `requireRole`), `errors.js` (respuesta de error única). |
| Controladores | `server/controllers/` | Validan y limpian la entrada (`server/lib/http.js`, `product-rules.js`), llaman al modelo y responden JSON con el código HTTP correcto. |
| Modelos | `server/models/` | Operaciones del dominio (productos, pedidos, inventario, autenticación) expuestas a los controladores. |
| Repositorios | `server/repositories/` | Acceso a datos: Prisma y SQL parametrizado dentro de transacciones. |
| Configuración | `server/config/db.js`, `server/orm/prisma.js` | Pool de PostgreSQL, transacciones y cliente Prisma. |
| Utilidades | `server/lib/` | JWT (`token.js`), contraseñas (`password.js`), errores HTTP, proxy de confianza. |

Ninguna ruta ni controlador ejecuta consultas: todo acceso a la base pasa por modelo → repositorio.

## Instalación y ejecución

Requisitos: Node.js 22 o superior y PostgreSQL 15 o superior.

```bash
npm ci                      # instala dependencias y genera el cliente Prisma
cp .env.example .env        # completa DATABASE_URL, JWT_SECRET y CORS_ORIGIN
npm run db:migrate          # aplica las migraciones de server/prisma/migrations
npm run db:seed             # datos base (roles, catálogos)
npm run db:check            # verifica las 68 tablas
npm start                   # http://127.0.0.1:5050/api/v1/salud
```

| Script | Qué hace |
|---|---|
| `npm run dev` | Servidor con recarga automática |
| `npm run lint` | ESLint sobre `server/` |
| `npm test` | Pruebas unitarias; con `TEST_DATABASE=true` también las de integración |
| `npm run db:import-catalog` · `npm run db:demo` | Catálogo e inventario de demostración (solo bases de prueba) |
| `RDA3_DEMO=true npm run db:demo-rda3` | Datos ficticios del RDA 3: FEFO/FIFO, Zhumir por jabas, Corona six pack |
| `npm run admin:create -- usuario correo nombre` | Crea un administrador; la contraseña se lee por entrada estándar, nunca por argumentos |

**Cuentas.** El registro público solo crea clientes. Los administradores se crean con `admin:create` o, en Render,
con `INITIAL_ADMIN_PASSWORD`. El repositorio no contiene contraseñas: las cuentas de prueba se generan en cada
base de pruebas.

## Variables de entorno

Todas se leen de `process.env`; ver [`.env.example`](.env.example).

| Variable | Obligatoria | Uso |
|---|---|---|
| `DATABASE_URL` | Sí | Conexión PostgreSQL (`?schema=michoks`) |
| `JWT_SECRET` | Sí en producción | Firma HS256 de los JWT; al menos 32 caracteres |
| `CORS_ORIGIN` | Sí | Orígenes exactos del frontend separados por comas; un valor inválido detiene el arranque |
| `PORT`, `HOST` | No | Puerto (5050) e interfaz (`127.0.0.1`; `0.0.0.0` en Render) |
| `NODE_ENV` | No | `production` activa HSTS y la validación del secreto |
| `SESSION_HOURS` | No | Vida del token y de la sesión (8 h por defecto) |
| `TRUST_PROXY` | No | Saltos de proxy de confianza; 3 en Render (Cloudflare → proxy interno → local) |
| `BUSINESS_TZ` | No | Zona horaria del negocio (`America/Guayaquil`) |
| `PGSSL` | No | `true` para exigir SSL verificado |
| `INITIAL_ADMIN_PASSWORD`, `INITIAL_DEMO_INVENTORY` | No | Arranque inicial en Render |
| `TEST_DATABASE` | Solo pruebas | Permite que las pruebas escriban en una base desechable |

## Persistencia: Prisma, modelos, consultas y migraciones

- **Modelos:** [`server/prisma/schema.prisma`](server/prisma/schema.prisma) declara los **68 modelos** del esquema `michoks`.
  El cliente compartido está en [`server/orm/prisma.js`](server/orm/prisma.js).
- **Migraciones:** [`server/prisma/migrations`](server/prisma/migrations): línea base, rotación por producto, simplificación de
  producto y operación RDA 3 (lotes, caducidad, FEFO/FIFO, empaques, Kardex con costo, idempotencia, auditoría). Se aplican
  con `prisma migrate deploy` y al arrancar en Render (`server/scripts/railway-init.js`), en una transacción con bloqueo consultivo.
- **Consultas:** Prisma resuelve la lectura administrativa paginada de las 68 tablas y la verificación de salud.
  Las operaciones que mueven stock (pedidos, reservas, recepciones, ajustes, armado de packs) usan **SQL parametrizado**
  (`$1, $2…`) dentro de `transaction()` con `SELECT … FOR UPDATE`, porque necesitan bloqueos de fila y funciones de PostgreSQL
  (`michoks_ext.disponible`, `michoks_ext.costo_lote`) que el ORM no expresa de forma atómica.
- **Integridad:** claves foráneas, `CHECK`, índices únicos y la función de costo por lote viven en la base, así que una regla
  no se puede saltar desde otro cliente.

## Autenticación JWT y roles

1. `POST /auth/login` verifica la contraseña con **bcrypt** y emite un **JWT HS256** firmado con `JWT_SECRET`
   (emisor `michoks`, audiencia `michoks-web`, expiración de 8 h). El token no lleva datos sensibles: solo el id de usuario.
2. La tabla `sesion` guarda un **resumen SHA-256** del token, su vencimiento y su revocación; cerrar sesión o revocarla desde el panel lo invalida antes de que expire.
3. `requireAuth` valida firma, emisor, audiencia, expiración, sesión activa y cuenta activa en **cada** petición privada.
4. `requireRole('administrador' | 'cliente')` aplica los roles de `usuario_rol`. Todo `/admin/*` exige administrador.
   Además, los pedidos, el carrito y las facturas del cliente se filtran por su `id_cliente` (control de propiedad).

## Contrato HTTP y endpoints

Base: `/api/v1` (también se acepta `/api`). Cuerpo JSON. Rutas privadas: `Authorization: Bearer <JWT>`.

**Respuestas**

```jsonc
// Éxito (200) o creación (201)
{ "status": "success", "data": { … }, "meta": { "total": 455, "limit": 20, "offset": 0 } }
// Error (400, 401, 403, 404, 409, 415, 422, 429, 500, 503)
{ "status": "error", "error": { "message": "Ya existe un producto con este código SKU.", "fields": { "sku": "…" }, "requestId": "…" } }
```

| Código | Cuándo |
|---|---|
| 200 / 201 | Lectura o actualización / creación |
| 400 | JSON mal formado |
| 401 | Falta sesión, token inválido, expirado o revocado |
| 403 | La sesión no tiene el rol necesario |
| 404 | Recurso o ruta inexistente |
| 409 | Conflicto de inventario, duplicado o registro con dependencias |
| 415 | Cuerpo que no es `application/json` |
| 422 | Validación fallida, con `fields` por campo |
| 429 | Límite de solicitudes o de intentos de ingreso |
| 500 / 503 | Error interno (mensaje genérico) / base no disponible |

**Públicos**

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/` | Índice de la API y versión |
| GET | `/salud` | Estado de la API y de la base |
| GET | `/salud/ip` | IP del cliente vista por la API (diagnóstico del proxy) |
| GET | `/productos` | Catálogo paginado (`q`, `category`, `sort`, `budget`, `limit`, `offset`) sin costos ni proveedores |
| GET | `/productos/categorias` | Categorías con productos visibles |
| GET | `/productos/:id` | Detalle público de un producto |
| POST | `/auth/registro` | Registro de cliente (201) |
| POST | `/auth/login` | Inicio de sesión: devuelve el JWT |

**Usuario autenticado (cliente; algunos también administrador)**

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/auth/me` | Cualquiera | Perfil y roles de la sesión |
| PUT | `/auth/contrasena` | Cualquiera | Cambiar la contraseña |
| POST | `/auth/logout` | Cualquiera | Revoca la sesión |
| GET | `/sucursales` | Cliente | Sucursales de retiro |
| GET · PUT | `/carrito` | Cliente | Leer o sincronizar el carrito |
| POST | `/pedidos` | Cliente, admin | Registrar pedido y reservar por lote (`Idempotency-Key`) |
| GET | `/pedidos/mis-pedidos` | Cliente, admin | Pedidos propios |
| GET | `/pedidos/:id` | Cliente, admin | Detalle de un pedido propio |
| POST | `/pedidos/:id/cancelacion` | Cliente | Cancelar un pedido propio y liberar la reserva |
| POST | `/pedidos/:id/pago-simulado` | Cliente | Pago simulado de prueba |
| GET | `/pedidos` | Admin | Pedidos de todos los clientes |

**Panel administrativo (todas exigen rol administrador)**

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/admin/resumen` | Contadores del panel |
| GET | `/admin/opciones/:name` | Opciones para selectores (incluye inactivos históricos) |
| GET · POST | `/admin/productos` | Listar con filtros · crear producto (simple o compuesto) |
| GET · PUT · DELETE | `/admin/productos/:id` | Detalle con diagnóstico · reemplazar · eliminar o desactivar si tiene historial |
| POST | `/admin/productos/:id/reactivacion` | Reactivar un producto |
| GET | `/admin/productos/:id/lotes` | Lotes del producto en orden FEFO/FIFO |
| GET | `/admin/kardex` | Kardex con filtros y costo unitario/total |
| GET | `/admin/kardex/:product` | Kardex de un producto |
| POST | `/admin/kardex/:id/correccion` | Corrección compensatoria trazable |
| POST | `/admin/inventario/ajustes` | Ajuste por motivo (merma, caducidad, conteo…) |
| POST | `/admin/inventario/armado` | Armar packs (ej. caja Zhumir de 12) consumiendo componentes |
| PATCH | `/admin/inventario/:product/rotacion` | Política de salida del producto |
| GET | `/admin/compras` | Órdenes de compra y recepciones |
| POST | `/admin/operaciones/compra-recibida` | Registrar compra (orden o recibida, por empaque) |
| POST | `/admin/operaciones/recibir` | Recibir una orden por lote |
| POST | `/admin/operaciones/ubicacion` · `conteo` | Crear ubicación de stock · conteo físico |
| POST | `/admin/operaciones/facturar` · `pagar` · `despachar` · `entregar` | Flujo de pedido y factura |
| GET | `/admin/pedidos` · `/admin/pedidos/:id` | Pedidos y detalle |
| POST | `/admin/pedidos/:id/transicion` | Cambio de estado validado por la tabla de transiciones |
| GET | `/admin/facturas` | Facturas |
| POST | `/admin/facturas/:id/anulacion` | Anular factura con motivo |
| GET | `/admin/proveedores` | Proveedores con filtros |
| DELETE | `/admin/proveedores/:id` | Eliminar o desactivar un proveedor |
| GET · POST | `/admin/config/:table` | Configuración RDA 3 (políticas, motivos, empaques) |
| PATCH | `/admin/config/:table/:id` | Actualizar configuración |
| POST | `/admin/sesiones/:id/revocacion` | Revocar una sesión |
| GET | `/admin/esquema` · `/admin/esquema/:table` | Metadatos de las 68 tablas (sin columnas sensibles) |
| GET | `/admin/:table` · `/admin/:table/registro` | Listar · obtener un registro por clave |
| POST · PUT · PATCH · DELETE | `/admin/:table` | CRUD genérico sobre una lista cerrada de tablas y columnas |

Para probar sin interfaz: [`server/pruebas.http`](server/pruebas.http) (REST Client) o
[`server/thunder-collection.json`](server/thunder-collection.json) (Thunder Client / Postman).

## Seguridad (OWASP Top 10)

| Riesgo | Control en MICHOKS |
|---|---|
| A01 Control de acceso roto | `requireAuth` + `requireRole` en cada ruta privada y filtro por propietario. Pruebas: 401 sin sesión y 403 con rol cliente. |
| A02 Fallas criptográficas | bcrypt con sal (sin truncar contraseñas largas), JWT firmado con un secreto de entorno, HTTPS y HSTS en producción, la API pública no expone costos ni proveedores. |
| A03 Inyección | Consultas parametrizadas, `ESCAPE` en búsquedas `ILIKE`, listas cerradas de tablas, columnas y estados, validación de tipos y longitudes con error 422. |
| A04 Diseño inseguro | `Idempotency-Key` en pedidos y movimientos, transacciones con bloqueo y tabla de transiciones de estado. |
| A05 Configuración insegura | helmet con CSP `default-src 'none'`, sin `x-powered-by`, JSON de 128 kB como máximo, CORS sin comodines que falla cerrado. |
| A07 Fallas de autenticación | 30 intentos de ingreso cada 15 min por cliente real (`trust proxy` = 3), sesiones revocables de 8 h. |
| A09 Registro y monitoreo | Registro JSON por solicitud y de errores 5xx con `requestId`, sin cuerpos, tokens ni contraseñas. |

## Registro de errores y monitoreo

- Cada respuesta lleva la cabecera `X-Correlation-ID`. Cada solicitud `/api` deja una línea JSON `{id, method, path, status}` en el registro de Render.
- `server/middleware/errors.js` traduce los errores de PostgreSQL y Prisma a códigos HTTP y mensajes de campo. Los errores 5xx se registran con `{requestId, code, message}` y el cliente recibe un mensaje genérico con el mismo `requestId`, para buscarlo en los logs.
- `/api/v1/salud` comprueba la conexión a la base y se usa como verificación de salud en Render.

## Pruebas y análisis estático

```bash
npm run lint                               # ESLint (flat config) sobre server/
npm test                                   # unitarias: reglas de producto, contraseñas, proxy, metadatos
TEST_DATABASE=true npm test                # + integración HTTP con supertest sobre una base desechable
```

33 pruebas con `node:test` y `supertest`:
- **Seguridad:** 401/403, JWT alterado, vida del token, cabeceras CSP, CORS, IP falsificada en `X-Forwarded-For`.
- **CRUD y validación:** campos por error y duplicados 409.
- **Inventario:** FEFO/FIFO, caducidad, packs Zhumir, Kardex con costo, corrección compensatoria.
- **Pedidos:** reserva, cancelación, idempotencia y facturas.

GitHub Actions (`.github/workflows`) crea una base PostgreSQL efímera, aplica las migraciones y el seed, ejecuta ESLint, verifica las 68 tablas y corre las pruebas en cada push y pull request.

## Despliegue en Render

| Ajuste | Valor |
|---|---|
| Tipo | Web Service (Node), rama `main` |
| Build | `npm ci --omit=dev` |
| Start | `node server/scripts/railway-init.js && npm start` (migración idempotente y arranque) |
| Health check | `/api/v1/salud` |
| Variables | `DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGIN`, `HOST=0.0.0.0`, `NODE_ENV=production`, `INITIAL_ADMIN_PASSWORD` (definidas en el panel de Render, nunca en el repositorio) |

En el plan gratuito, la primera petición tras un periodo inactivo tarda unos 20 s mientras el servicio despierta.
