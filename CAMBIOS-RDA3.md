# MICHOKS · RDA 3 — Qué se hizo y qué se corrigió (backend)

## Enlaces

| Qué | Enlace |
| --- | --- |
| API publicada (Render) | https://michoks-web.onrender.com/api/v1/salud |
| Tienda y panel (frontend) | https://michoks-frontend.onrender.com |
| Código del frontend y sus cambios | https://github.com/Brayton230406/Frontend/blob/main/CAMBIOS-RDA3.md |
| Informe completo (PDF) | https://github.com/Brayton230406/Frontend/blob/main/docs/RDA3-MICHOKS.pdf |

## Qué se hizo en el RDA 3

- **Reglas en el servidor**, dentro de transacciones: lotes con fecha de ingreso y caducidad, salida **FEFO o FIFO** por categoría o por producto, reservas por lote, Kardex inmutable con correcciones compensatorias y transiciones de pedido validadas.
- **Compras por empaque** (six pack, jaba): se registran paquetes y se guardan unidades mínimas con costo unitario = costo del paquete ÷ unidades.
- **Productos compuestos:** «armar al vender» (disponible = componente que menos alcanza) y «stock propio» (armado previo con lote ARM-n).
- **Seguridad:** JWT con sesión revocable, roles y propiedad, helmet, límite de tasa, CORS con lista exacta, errores por campo e idempotencia (`Idempotency-Key`).
- **Migración aditiva e idempotente** (`server/prisma/migrations/20261207000000_rda3_operacion`) que se aplica al arrancar en Render.

## Correcciones de la prueba desde cero (ejemplo Zhumir por jabas y six packs)

| Problema | Corrección | Archivo |
| --- | --- | --- |
| País de la marca: «Ecuador» en una columna `CHAR(2)` daba un 422 genérico | Validación de longitud por campo en los catálogos y mensaje para `ck_marca_pais` | `server/repositories/admin.repository.js`, `server/middleware/errors.js` |
| El Kardex de administración no devolvía el costo | `/admin/kardex` devuelve `costo_unitario` y `costo_total` | `server/repositories/admin-inventory.repository.js` |
| La caja armada (lote ARM-n) no tenía costo | Función `michoks_ext.costo_lote`: lote comprado = promedio ponderado de sus compras; lote armado = costo de los componentes consumidos ÷ cajas (si falta algún costo, queda «sin costo») | migración RDA 3 |
| El límite de intentos no distinguía usuarios en Render (todas las peticiones llegaban con la IP del proxy) y Express mostraba `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` | `trust proxy` = 3 saltos, medidos en Render (cliente → Cloudflare → proxy interno → proxy local; configurable con `TRUST_PROXY`): cada cliente tiene su contador y una IP inventada en `X-Forwarded-For` no lo reinicia. `/api/v1/salud/ip` devuelve al cliente su propia IP para comprobarlo | `server/app.js`, `server/lib/proxy.js` |
| `/admin/resumen` tardaba 3,2 s en producción | Consulta por conjuntos: **0,17 s**, mismos contadores | `server/repositories/admin-catalogs.repository.js` |

## Pruebas

```bash
npm run lint
npm test        # 33/33 con PostgreSQL de pruebas (DATABASE_URL en .env)
```

Incluyen: FEFO de Coca-Cola, FIFO de whisky, caja Zhumir x12 en ambos modos, costo en entradas y salidas del Kardex, país de origen con error por campo y equivalencia del Resumen.

## Ajustes finales a la rúbrica (9 de diciembre de 2026)

- **Sesión y JWT de 8 h**, configurable con `SESSION_HOURS`.
- **CSP estricta** `default-src 'none'`: la API solo entrega JSON, así que se quitó `'unsafe-eval'`.
- **`/salud/ip`** ahora responde con el formato `{status, data}`.
- **Dependencia `vue` eliminada:** estaba sin uso.
- **README técnico completo**, con tabla de endpoints, variables, MVC, OWASP, pruebas y despliegue, más `.env.example`. ESLint corre ahora en el CI.
- **Pruebas:** 33/33.

## Códigos automáticos y empaque por proveedor (9 de diciembre de 2026)

- **Migración aditiva e idempotente** `20261209000000_empaque_proveedor`: crea `michoks_ext.producto_proveedor_empaque`, con el empaque y el precio del empaque por proveedor y producto. La aplica `init-db.js` al arrancar.
- **SKU:**
  - `GET /admin/productos/siguiente-sku` devuelve una vista previa;
  - al crear sin SKU, el servidor asigna el siguiente `MCH-####` con un bloqueo consultivo, sin duplicados.
- **Código del proveedor:** si no se envía, se conserva el existente o se usa el SKU.
- **Proveedores del producto:** aceptan `id_empaque` + `costo_empaque`; `producto_proveedor.costo` se calcula como costo por botella.
- **`GET /admin/proveedores/:id/productos`:** devuelve los productos del proveedor con empaque, último precio y si exigen caducidad.
- **Compras:**
  - aceptan `id_empaque`, que debe coincidir con las unidades del paquete, y recuerdan el último empaque y precio;
  - lote sin código → `L-AAAAMMDD-NN`, consecutivo por producto y día. Lo mismo en los ajustes.
- **Opciones de ubicaciones:** muestran «Almacén · descripción (código)».
- **Pruebas:** 34/34 · ESLint 0.

## Pagos con tarjeta y entrega en la factura (9 de diciembre de 2026)

Se encontraron al recorrer producción como administrador y cliente.

- **Entrega dentro de la factura:**
  - migración aditiva e idempotente `20261210000000_entrega_factura`, que crea `michoks_ext.factura_entrega`;
  - las facturas de pedidos a domicilio suman USD 3,00 al subtotal y al total, sin IVA adicional, igual que en el checkout. Antes la factura quedaba USD 3,00 por debajo de lo cobrado;
  - las facturas ya emitidas no se modifican;
  - pedidos y facturas exponen el campo `entrega`.
- **Pago con tarjeta simulado:**
  - `POST /pedidos/:id/pago-simulado` ahora registra un pago confirmado y lo aplica a la factura, con la misma regla que el pago de administración;
  - antes el pedido pasaba a Pagado pero la factura mostraba Pagado $0,00, y al anularlo no se registraba reembolso.
- **Reparación de pagos antiguos:**
  - `settleSimulatedPayments` corrige al arrancar los pagos simulados antiguos: los confirma, los aplica hasta el saldo de la factura vigente y pasa a Pagado los pedidos que siguen Pendiente;
  - reemplaza a `updatePaidOrders` y es idempotente.
- **El detalle del pedido** incluye lo pagado de la factura.
- **Pruebas:** 34/34, con la integración ampliada: entrega, pago aplicado y reparación de un pago antiguo.

## Factura en HTML (9 de diciembre de 2026)

- **Endpoints:**
  - `GET /pedidos/:id/factura` para el cliente, solo sobre sus propios pedidos;
  - `GET /admin/facturas/:id` para administración.
- **Contenido de la factura:** datos fiscales congelados, líneas con base e IVA y los componentes de las cajas, entrega, pagos aplicados y nota de crédito.
- **Disponibilidad:** solo cuando la factura está pagada por completo. Si no lo está, responde `409` con «La factura se podrá ver cuando el pedido esté pagado.».
- **Pruebas:** la integración se amplió con la factura pagada, la factura sin pagar y la factura inexistente.

## Despacho a domicilio desde el panel (9 de diciembre de 2026)

- **Fallo encontrado en producción:** ningún pedido a domicilio se podía despachar desde el panel. El diálogo no pedía la tarifa ni la ventana horaria, el controlador las descartaba y no había tarifas vigentes.
- **Migración `20261211000000_tarifa_estandar`:** crea la zona «Cobertura MICHOKS» con una tarifa de USD 3,00, igual a lo que se cobra en la factura. Es idempotente.
- **Opción `tarifas_delivery`:** muestra solo las tarifas vigentes, con la estándar primero.
- **Transición a Despachado:**
  - usa la tarifa elegida o, si no hay, la estándar;
  - usa la ventana elegida o, si no hay, las próximas 2 horas;
  - una ventana que termina antes de empezar responde `422`.
- **Pruebas:** nueva prueba en `rda3.test.js`, 35/35.

## Transportista estándar (9 de diciembre de 2026)

- **Migración `20261212000000_reparto_estandar`:** crea el transportista «Reparto MICHOKS» de forma idempotente.
- **Por qué:** en una instalación limpia no había ningún transportista, así que un pedido a domicilio no podía despacharse. El CI lo detectó.
- **Pruebas:** `rda3.test.js` despacha con ese transportista. 35/35.

## Despliegue

Render despliega la rama `main` (servicio `michoks-web`). Al arrancar ejecuta `server/scripts/railway-init.js`, que aplica la migración. Las credenciales viven en variables de entorno de Render (`DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGIN`), nunca en el repositorio.
