import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { app } from '../app.js';
import { pool, transaction } from '../config/db.js';
import { hashPassword } from '../lib/password.js';

const api = supertest(app);
const prefix = '/api/v1';
after(() => pool.end());

test('detrás de Cloudflare y Render: la IP no se falsifica y el límite cuenta por cliente', async () => {
  const before = app.get('trust proxy');
  app.set('trust proxy', 3); // cliente → Cloudflare → proxy de Render → proxy local → API
  try {
    // Cadena real medida en Render: [cliente, Cloudflare, 10.x] + socket 127.0.0.1. Lo inventado queda a la izquierda.
    const spoofed = await api.get(prefix + '/salud/ip').set('X-Forwarded-For', '203.0.113.66, 198.51.100.7, 104.16.0.1, 10.26.0.4').expect(200);
    assert.equal(spoofed.body.data.ip, '198.51.100.7');
    assert.deepEqual(Object.keys(spoofed.body.data), ['ip']);
    const remaining = r => Number(/r=(\d+)/.exec(r.headers.ratelimit)[1]);
    const a1 = await api.get(prefix + '/salud/ip').set('X-Forwarded-For', '1.1.1.1, 198.51.100.21, 104.16.0.1, 10.26.0.4');
    const a2 = await api.get(prefix + '/salud/ip').set('X-Forwarded-For', '2.2.2.2, 198.51.100.21, 104.16.0.2, 10.27.0.9');
    assert.equal(remaining(a2), remaining(a1) - 1); // otra IP inventada u otro proxy no reinician el contador
    const b1 = await api.get(prefix + '/salud/ip').set('X-Forwarded-For', '198.51.100.22, 104.16.0.1, 10.26.0.4');
    assert.ok(remaining(b1) > remaining(a2)); // otro cliente tiene su propio contador
  } finally {
    app.set('trust proxy', before);
  }
});

test('expone solo la API JSON con cabeceras seguras y protege rutas privadas', async () => {
  const origin = 'https://brayton230406.github.io';
  await api.options('/api/productos').set('Origin',origin).set('Access-Control-Request-Method','GET').expect('Access-Control-Allow-Origin',origin);
  const unrelated = await api.get('/api/v1').set('Origin','https://example.test');
  assert.equal(unrelated.headers['access-control-allow-origin'], undefined);
  await api.get('/').expect(302).expect('Location', '/api/v1');
  const root = await api.get('/api/v1').expect(200);
  assert.equal(root.headers['content-security-policy'], "default-src 'none';frame-ancestors 'none'");
  assert.equal(root.headers['x-content-type-options'], 'nosniff');
  assert.equal(root.headers['x-powered-by'], undefined);
  assert.equal(root.body.data.version, 'v1');
  assert.equal(root.body.data.rutas.productos, '/api/v1/productos');
  await api.get('/database/michoks-68.sql').expect(404);
  await api.get(prefix + '/admin/esquema').expect(401);
  await api.post(prefix + '/pedidos').send({}).expect(401);
  await api.get(prefix + '/productos?limit=-1').expect(422);
});

test('PostgreSQL: cuenta, carrito, pedido, inventario y administración', {
  skip: process.env.TEST_DATABASE !== 'true',
}, async () => {
  // Usar únicamente una base de pruebas desechable inicializada con db:init.
  const suffix = randomUUID().slice(0, 8);
  const password = 'Prueba-local-123';
  const { id, admin } = await transaction(async db => {
    const {rows: [admin]} = await db.query('INSERT INTO usuario(nombre_usuario,nombre,correo,password_hash) VALUES($1,$1,$2,$3) RETURNING id_usuario', [
      'admin_' + suffix, 'admin_' + suffix + '@example.test', await hashPassword(password),
    ]);
    await db.query("INSERT INTO usuario_rol(id_usuario,codigo_rol) VALUES($1,'administrador')", [admin.id_usuario]);
    await db.query('INSERT INTO administrador(id_usuario) VALUES($1)', [admin.id_usuario]);
    const {rows: [unit]} = await db.query('INSERT INTO unidad_medida(nombre,simbolo) VALUES($1,$2) RETURNING id_unidad_medida', ['Unidad ' + suffix, suffix]);
    const {rows: [brand]} = await db.query('INSERT INTO marca(nombre) VALUES($1) RETURNING id_marca', ['Marca ' + suffix]);
    const {rows: [size]} = await db.query("INSERT INTO presentacion(id_unidad_medida,nombre,cantidad) VALUES($1,'750 ml',1) RETURNING id_presentacion", [unit.id_unidad_medida]);
    const {rows: [product]} = await db.query("INSERT INTO producto(id_marca,id_presentacion,sku,nombre,precio_base) VALUES($1,$2,$3,'Producto de prueba',12.50) RETURNING id_producto", [brand.id_marca, size.id_presentacion, suffix]);
    const {rows: [warehouse]} = await db.query("INSERT INTO almacen(nombre,direccion) VALUES($1,'Dirección de prueba') RETURNING id_almacen", ['Almacén ' + suffix]);
    const {rows: [bin]} = await db.query("INSERT INTO ubicacion(id_almacen,codigo) VALUES($1,'A') RETURNING id_ubicacion", [warehouse.id_almacen]);
    const {rows: [link]} = await db.query('INSERT INTO producto_almacen(id_producto,id_almacen) VALUES($1,$2) RETURNING id_producto_almacen', [product.id_producto, warehouse.id_almacen]);
    await db.query('INSERT INTO existencia(id_producto_almacen,id_ubicacion,cantidad) VALUES($1,$2,2)', [link.id_producto_almacen, bin.id_ubicacion]);
    return { id: product.id_producto, admin: 'admin_' + suffix };
  });
  await api.get(prefix + '/salud').expect(200);
  const {body: catalog} = await api.get(prefix + '/productos?q=' + suffix).expect(200);
  assert.equal(catalog.data[0].stock, 2);
  const username = 'cliente_' + suffix;
  await api.post(prefix + '/auth/registro').send({
    nombre_usuario: username, nombre: 'Cliente de prueba', correo: username + '@example.test',
    password, mayor_edad: true, acepta_terminos: true,
  }).expect(201);
  async function signIn(identifier) {
    const {body} = await api.post(prefix + '/auth/login').send({identifier,password}).expect(200);
    return 'Bearer ' + body.data.token;
  }
  const token = await signIn(username);
  const jwt = token.slice('Bearer '.length);
  assert.equal(jwt.split('.').length, 3);
  const parts = jwt.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  assert.ok(claims.exp - claims.iat <= 8 * 3600, 'la sesión dura como máximo 8 h por defecto');
  assert.equal(claims.password_hash, undefined);
  const tampered = parts[0] + '.' + parts[1] + '.' + (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  await api.get(prefix + '/auth/me').set('Authorization', 'Bearer ' + tampered).expect(401);

  await api.get(prefix + '/admin/esquema').set('Authorization', token).expect(403);
  await api.get('/api/pedidos').set('Authorization', token).expect(403);
  await api.post('/api/productos').set('Authorization', token).send({}).expect(403);
  const items = [{id_producto: id, cantidad: 2}];
  await api.put(prefix + '/carrito').set('Authorization', token).send({items, previos: []}).expect(200);
  await api.put(prefix + '/carrito').set('Authorization', token).send({items: [], previos: []}).expect(409);
  await api.post(prefix + '/admin/operaciones/conteo').set('Authorization', token).send({}).expect(403);
  await api.put(prefix + '/carrito').set('Authorization', token).send({items:[{id_producto:id,cantidad:3}]}).expect(409);
  const {body: cart} = await api.get(prefix + '/carrito').set('Authorization', token).expect(200);
  assert.equal(Number(cart.data[0].cantidad), 2);
  await api.post(prefix + '/pedidos').set('Authorization', token).send({items:[{id_producto:id,cantidad:3}],modalidad_entrega:'retiro'}).expect(409);
  const {body: before} = await api.get(prefix + '/pedidos/mis-pedidos').set('Authorization', token).expect(200);
  assert.deepEqual(before.data, []);
  const {body: order} = await api.post(prefix + '/pedidos').set('Authorization', token).send({
    items, desde_carrito:true, modalidad_entrega:'retiro',
  }).expect(201);
  await api.post(prefix + '/pedidos').set('Authorization', token).send({
    items, desde_carrito:true, modalidad_entrega:'retiro',
  }).expect(409);
  const orderPath = prefix + '/pedidos/' + order.data.id_pedido;
  const {body: detail} = await api.get(orderPath).set('Authorization', token).expect(200);
  assert.equal(detail.data.detalles[0].precio_unitario, '12.50');
  await api.post(orderPath + '/cancelacion').set('Authorization', token).expect(200);
  const {body: product} = await api.get(prefix + '/productos/' + id).expect(200);
  assert.equal(product.data.stock, 2);
  const otherSession = await signIn(username);
  await api.put(prefix + '/auth/contrasena').set('Authorization', token).send({
    actual:password, nueva:'Nueva-Clave-123',
  }).expect(204);
  await api.get(prefix + '/auth/me').set('Authorization', otherSession).expect(401);
  await api.get(prefix + '/auth/me').set('Authorization', token).expect(200);


  const adminToken = await signIn(admin);
  await api.get('/api/pedidos').set('Authorization', adminToken).expect(200);
  const baseProduct = await pool.query('SELECT id_marca,id_presentacion FROM producto WHERE id_producto=$1', [id]);
  const fields = {...baseProduct.rows[0], sku: 'crud-' + suffix, nombre: 'Producto CRUD', precio_base: '9.50'};
  const {body: created} = await api.post('/api/productos').set('Authorization', adminToken).send({...fields,stock_inicial:0}).expect(201);
  const productPath = '/api/productos/' + created.data.id_producto;
  await api.put(productPath).set('Authorization', adminToken).send({...fields,nombre:'Editado'}).expect(200);
  await api.delete(productPath).set('Authorization', adminToken).expect(204);
  const {body: schema} = await api.get(prefix + '/admin/esquema').set('Authorization', adminToken).expect(200);
  assert.equal(schema.data.length, 68);
  for (const table of schema.data) {
    await api.get(prefix + '/admin/' + table.name + '?limit=1').set('Authorization', adminToken).expect(200);
  }
  const {body: location} = await api.post(prefix + '/admin/operaciones/ubicacion')
    .set('Authorization', adminToken).send({almacen:'Conteo ' + suffix,direccion:'Dirección de prueba',codigo:'A'}).expect(201);
  await api.post('/api/productos').set('Authorization',adminToken).send(fields).expect(422);
  const stocked=await api.post('/api/productos').set('Authorization',adminToken).send({...fields,stock_inicial:4,id_ubicacion:location.data.id_ubicacion}).expect(201);
  const published=await api.get('/api/productos/'+stocked.body.data.id_producto).expect(200);
  assert.equal(Number(published.body.data.stock),4);
  const createAdmin = async (table,data) => (await api.post(prefix+'/admin/'+table).set('Authorization',adminToken).send(data).expect(201)).body.data;
  const terms = await createAdmin('condicion_pago',{nombre:'Contado '+suffix});
  const supplier = await createAdmin('proveedor',{id_condicion_pago:terms.id_condicion_pago,razon_social:'Distribuidora QA',identificacion_fiscal:suffix});
  const purchasePath = prefix+'/admin/operaciones/compra-recibida';
  const productId = stocked.body.data.id_producto;
  const lot = await createAdmin('lote',{id_producto:productId,codigo_lote:'LOTE-'+suffix});
  const delivery = {solicitud:randomUUID(),id_proveedor:supplier.id_proveedor,id_ubicacion:location.data.id_ubicacion,
    items:[{id_producto:productId,id_lote:lot.id_lote,cantidad:1,unidades_por_compra:3,costo:'3.75'}]};
  await api.post(purchasePath).set('Authorization',token).send(delivery).expect(403);
  const {body:receipt} = await api.post(purchasePath).set('Authorization',adminToken).send(delivery).expect(201);
  await api.post(purchasePath).set('Authorization',adminToken).send(delivery).expect(201);
  const bought = await pool.query('SELECT id_proveedor,estado FROM compra WHERE id_compra=$1',[receipt.data.id_compra]);
  assert.equal(bought.rows[0].id_proveedor,supplier.id_proveedor);
  assert.equal(bought.rows[0].estado,'recibida');
  assert.equal((await api.get('/api/productos/'+productId)).body.data.stock,7);
  const {body:kardex} = await api.get(prefix+'/admin/kardex/'+productId).set('Authorization',adminToken).expect(200);
  const entry = kardex.data.find(row=>row.movimiento==='Entrada por compra');
  assert.equal(Number(entry.unidades),3);
  assert.equal(Number(entry.costo_unitario),1.25);
  assert.equal(entry.codigo_lote,lot.codigo_lote);
  const quantities = cantidad => [{id_producto:productId,cantidad}];
  await api.put(prefix+'/carrito').set('Authorization',token).send({items:quantities(8)}).expect(409);
  await api.put(prefix+'/carrito').set('Authorization',token).send({items:quantities(7)}).expect(200);
  const orderReceived = cantidad => api.post(prefix+'/pedidos').set('Authorization',token).send({items:quantities(cantidad),modalidad_entrega:'retiro'});
  await orderReceived(8).expect(409);
  await orderReceived(7).expect(201);
  assert.equal((await api.get('/api/productos/'+productId)).body.data.stock,0);
  await api.post(prefix + '/auth/logout').set('Authorization', token).expect(204);
  await api.get(prefix + '/auth/me').set('Authorization', token).expect(401);
  const count = (cantidad) => api.post(prefix + '/admin/operaciones/conteo').set('Authorization', adminToken)
    .send({id_producto:id,id_ubicacion:location.data.id_ubicacion,cantidad,referencia:'Conteo de prueba'});
  const {body: adjusted} = await count('8').expect(200);
  await count('8').expect(200);
  await count('5').expect(200);
  const {rows: movements} = await pool.query(`SELECT t.signo,m.cantidad FROM movimiento_inventario m
    JOIN tipo_movimiento t USING(id_tipo_movimiento) WHERE id_existencia=$1 ORDER BY id_movimiento_inventario`,
  [adjusted.data.id_existencia]);
  assert.deepEqual(movements, [{signo:1,cantidad:'8.000'},{signo:-1,cantidad:'3.000'}]);
  const brands = prefix + '/admin/marca';
  const {body: brand} = await api.post(brands).set('Authorization', adminToken).send({nombre:'CRUD ' + suffix}).expect(201);
  const key = {id_marca: brand.data.id_marca};
  await api.patch(brands).set('Authorization', adminToken).send({key,data:{nombre:'Actualizada ' + suffix}}).expect(200);
  await api.delete(brands).set('Authorization', adminToken).send({key}).expect(204);
});
