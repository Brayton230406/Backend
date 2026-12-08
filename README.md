# MICHOKS · API de la tienda

> **RDA 3:** resumen en español de lo que se hizo y se corrigió, con enlaces → [CAMBIOS-RDA3.md](CAMBIOS-RDA3.md)


Node.js 22+, Express 5, PostgreSQL y Prisma 6. La aplicación pública consume [la API v1](https://michoks-web.onrender.com/api/v1) desde [GitHub Pages](https://brayton230406.github.io/Frontend/).

## Ejecutar en desarrollo

1. Crea una base PostgreSQL vacía y configura en un archivo local `.env` las variables del ejemplo inferior. Genera tu propio secreto JWT.
2. Ejecuta `npm ci`, `npm run db:migrate`, `npm run db:seed` y `npm run db:check` desde la raíz.
3. Para cargar un catálogo de demostración ejecuta `npm run db:import-catalog` y `npm run db:demo`. La segunda orden registra diez unidades por producto nuevo en la ubicación de demostración.
4. Ejecuta `npm start` y consulta `http://127.0.0.1:5050/api/v1/salud`. El frontend local usa su propio proxy.
5. El registro público crea clientes. Para crear un administrador, usa `npm run admin:create -- nombre_usuario correo nombre` y suministra la contraseña por entrada estándar desde un gestor de secretos.

```dotenv
DATABASE_URL=postgresql://USUARIO:CLAVE@localhost:5432/michoks?schema=michoks
JWT_SECRET=REEMPLAZAR_POR_UN_SECRETO_ALEATORIO_DE_AL_MENOS_32_BYTES
CORS_ORIGIN=https://brayton230406.github.io
PORT=5050
```

## Modelo y persistencia

Las rutas en `server/routes` seleccionan middleware y controladores HTTP. Los controladores validan la petición y traducen el resultado a JSON. Los modelos delegan el acceso a los repositorios. El cliente Prisma compartido consulta el esquema de 68 modelos, incluida la lectura administrativa paginada. Los pedidos y reservas usan SQL parametrizado, transacciones y bloqueos de inventario. PostgreSQL calcula la disponibilidad y el servidor toma el precio del producto. La suma de los detalles determina el subtotal.

La migración inicial conserva claves foráneas, índices y restricciones SQL en `server/prisma/migrations`. Sobre una base existente creada con el modelo anterior, verifica primero que coincide con la migración y registra la línea base con `npx prisma migrate resolve --applied 20261119000000_baseline` antes de aplicar migraciones posteriores. El despliegue puede consultar las tablas existentes directamente.

## Autenticación y autorización

`usuario` guarda la identidad y el hash de contraseña. `usuario_rol(id_usuario,codigo_rol)` vincula cada cuenta con `rol` mediante una clave primaria compuesta. `cliente` y `administrador` conservan los perfiles. El registro crea el perfil cliente en una transacción. El inicio de sesión entrega un JWT. La tabla `sesion` conserva un resumen del token, su vencimiento y revocación. Cada petición protegida comprueba la sesión, el estado de la cuenta y los roles activos.

## Contrato HTTP

Las rutas aceptan los prefijos `/api/v1` y `/api`. Envía JSON y, en rutas privadas, `Authorization: Bearer <JWT>`.

| Método y recurso | Acceso | Resultado |
|---|---|---|
| POST /auth/register, POST /auth/login | Público | Registro 201 o sesión 200 |
| GET /productos, GET /productos/:id | Público | Catálogo paginado o detalle |
| POST /productos, PUT /productos/:id, DELETE /productos/:id | Administrador | Crear, reemplazar o eliminar un producto |
| GET y PUT /carrito | Cliente | Leer o sincronizar su carrito |
| POST /pedidos | Cliente o administrador | Registrar pedido y reservar existencias en una transacción. Un administrador sin perfil de cliente indica id_cliente |
| GET /pedidos/mis-pedidos | Autenticado con rol cliente o administrador | Pedidos de su propio perfil |
| GET /pedidos | Administrador | Pedidos de todos los clientes, con limit y offset |
| GET /admin/esquema, GET /admin/:tabla | Administrador | Definiciones y registros de las 68 tablas |

La API devuelve 401 al faltar sesión, 403 por falta de permiso, 404 para un recurso ausente, 409 en conflictos de inventario o integridad y 422 ante entradas inválidas. Devuelve un identificador de solicitud para correlacionar errores con el registro del servidor.

## Seguridad y pruebas

- **Control de acceso roto.** Los middleware verifican la sesión y los roles en cada operación privada. Los pedidos personales se filtran por el cliente de la sesión.
- **Inyección.** Los repositorios usan parámetros para valores y una lista cerrada de tablas y columnas para las operaciones administrativas.
- **Fallos de autenticación.** bcrypt protege las contraseñas nuevas. Al entrar correctamente, una cuenta antigua con scrypt actualiza su hash. Se limitan los intentos y se puede revocar la sesión. El frontend usa HTTPS y el origen autorizado es explícito.

GitHub Actions crea una base PostgreSQL desechable, aplica la migración y el seed, verifica las 68 tablas y ejecuta `npm test`. Para repetir la integración, usa una base exclusiva de prueba con `TEST_DATABASE=true`; las pruebas escriben pedidos, usuarios e inventario. Las operaciones comerciales se ensayan ahí.
