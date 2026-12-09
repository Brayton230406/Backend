// Pruebas de integración del RDA 3. Solo con TEST_DATABASE=true sobre una base desechable: crean datos ficticios.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { app } from '../app.js';
import { pool, transaction, businessToday } from '../config/db.js';
import { hashPassword } from '../lib/password.js';

const api = supertest(app);
const P = '/api/v1';
const enabled = process.env.TEST_DATABASE === 'true';
after(() => pool.end());
const day = offset => businessToday(offset);

test('RDA 3: productos, lotes FEFO/FIFO, caducidad, Kardex, compuestos, pedidos y facturas', { skip: !enabled }, async t => {
  const s = randomUUID().slice(0, 8);
  const password = 'Prueba-rda3-12345';
  await transaction(async db => {
    const hash = await hashPassword(password);
    const { rows: [admin] } = await db.query('INSERT INTO usuario(nombre_usuario,nombre,correo,password_hash) VALUES($1,$2,$3,$4) RETURNING id_usuario',
      ['adm_' + s, 'Admin RDA3 ' + s, `adm_${s}@example.test`, hash]);
    await db.query("INSERT INTO usuario_rol(id_usuario,codigo_rol) VALUES($1,'administrador')", [admin.id_usuario]);
    await db.query('INSERT INTO administrador(id_usuario) VALUES($1)', [admin.id_usuario]);
  });
  for (const who of ['cli_' + s, 'otro_' + s]) {
    await api.post(P + '/auth/registro').send({ nombre_usuario: who, nombre: 'Cliente ' + who, correo: who + '@example.test', password, mayor_edad: true, acepta_terminos: true }).expect(201);
  }
  const signIn = async user => 'Bearer ' + (await api.post(P + '/auth/login').send({ identifier: user, password }).expect(200)).body.data.token;
  const admin = await signIn('adm_' + s), client = await signIn('cli_' + s), other = await signIn('otro_' + s);
  const as = (token, req) => req.set('Authorization', token);
  const post = async (path, body, status = 201, token = admin, headers = {}) => {
    const r = await as(token, api.post(P + path)).set(headers).send(body);
    assert.equal(r.status, status, path + ' ' + JSON.stringify(r.body));
    return r.body.data ?? r.body;
  };
  const get = async (path, token = admin, status = 200) => {
    const r = await as(token, api.get(P + path));
    assert.equal(r.status, status, path + ' ' + JSON.stringify(r.body));
    return r.body;
  };

  await t.test('seguridad: sin sesión 401 y cliente sin permisos administrativos 403', async () => {
    await api.get(P + '/admin/productos').expect(401);
    await as(client, api.get(P + '/admin/productos')).expect(403);
    await as(client, api.post(P + '/admin/inventario/ajustes')).send({}).expect(403);
    await as(client, api.post(P + '/admin/pedidos/1/transicion')).send({ destino: 'Pagado' }).expect(403);
    await as(admin, api.post(P + '/admin/movimiento_inventario')).send({ cantidad: 1 }).expect(403);
    await as(admin, api.patch(P + '/admin/factura')).send({ key: { id_factura: '1' }, data: { total: 0 } }).expect(403);
  });

  // Catálogos base creados por el administrador: deben aparecer en los selectores al recargar opciones.
  const unit = await post('/admin/unidad_medida', { nombre: 'Mililitro ' + s, simbolo: 'ml' + s });
  const bottle = await post('/admin/presentacion', { id_unidad_medida: unit.id_unidad_medida, nombre: 'Botella 500 ml', cantidad: 500 });
  const bottle750 = await post('/admin/presentacion', { id_unidad_medida: unit.id_unidad_medida, nombre: 'Botella 750 ml', cantidad: 750 });
  const box = await post('/admin/presentacion', { id_unidad_medida: unit.id_unidad_medida, nombre: 'Caja surtida x12', cantidad: 8400, unidades_pack: 12 });
  const brand = await post('/admin/marca', { nombre: 'Marca RDA3 ' + s });
  const mixers = await post('/admin/categoria', { nombre: 'Mezcladores ' + s });
  const spirits = await post('/admin/categoria', { nombre: 'Destilados ' + s });
  const terms = await post('/admin/condicion_pago', { nombre: 'Contado ' + s });
  const supplier = await post('/admin/proveedor', { id_condicion_pago: terms.id_condicion_pago, razon_social: 'Distribuidora Andina ' + s, identificacion_fiscal: 'RUC' + s });
  const location = await post('/admin/operaciones/ubicacion', { almacen: 'Bodega RDA3 ' + s, direccion: 'Av. Prueba 123', codigo: 'A-01' });
  await post('/admin/config/categoria_config', { id_categoria: mixers.id_categoria, politica_salida: 'FEFO', requiere_caducidad: true });
  await post('/admin/config/categoria_config', { id_categoria: spirits.id_categoria, politica_salida: 'FIFO', requiere_caducidad: false });

  await t.test('selectores: nuevas categorías, presentaciones y proveedores quedan disponibles', async () => {
    const [cats, sizes, sups] = await Promise.all(['categorias', 'presentaciones', 'proveedores'].map(n => get('/admin/opciones/' + n)));
    assert.ok(cats.data.some(o => o.value === String(mixers.id_categoria) && o.politica_salida === 'FEFO'));
    assert.ok(sizes.data.some(o => o.value === String(box.id_presentacion) && /pack de 12/.test(o.label)));
    assert.ok(sups.data.some(o => o.value === String(supplier.id_proveedor) && o.activo));
  });

  await t.test('catálogo genérico: país de origen con nombre completo da error junto al campo', async () => {
    const wrong = await post('/admin/marca', { nombre: 'Marca país ' + s, pais_origen: 'Ecuador' }, 422);
    assert.match(wrong.error.fields.pais_origen, /código de 2 letras/);
    const lower = await post('/admin/marca', { nombre: 'Marca país ' + s, pais_origen: 'ec' }, 422);
    assert.match(lower.error.fields.pais_origen, /código de 2 letras/);
    const okBrand = await post('/admin/marca', { nombre: 'Marca país ' + s, pais_origen: 'EC' });
    assert.equal(okBrand.pais_origen, 'EC');
  });

  const base = (extra = {}) => ({ id_marca: brand.id_marca, id_presentacion: bottle.id_presentacion, precio_base: '1.25', proveedores: [{ id_proveedor: supplier.id_proveedor, costo: '0.60' }], ...extra });
  let coca;
  await t.test('CRUD de productos: validación por campo, presentación, proveedor y persistencia', async () => {
    const invalid = await as(admin, api.post(P + '/admin/productos')).send({ nombre: 'x', sku: 'con espacio', precio_base: '-1' }).expect(422);
    for (const f of ['nombre', 'sku', 'id_marca', 'id_presentacion', 'precio_base']) assert.ok(invalid.body.error.fields[f], f);
    coca = await post('/admin/productos', base({ nombre: 'Coca-Cola 500 ml ' + s, sku: 'COCA-' + s, categorias: [mixers.id_categoria] }));
    assert.equal(coca.presentacion, 'Botella 500 ml');
    assert.equal(coca.proveedores_detalle[0].id_proveedor, String(supplier.id_proveedor));
    assert.equal(coca.politica, 'FEFO');
    assert.equal(coca.politica_origen, 'categoria');
    assert.equal(coca.requiere_caducidad, true);
    assert.equal(coca.estado_catalogo.visible, true);
    assert.equal(coca.estado_catalogo.comprable, false);
    assert.ok(coca.estado_catalogo.faltantes.some(f => f.codigo === 'SIN_STOCK' && f.accion));
    const dup = await as(admin, api.post(P + '/admin/productos')).send(base({ nombre: 'Duplicado', sku: 'coca-' + s }));
    assert.equal(dup.status, 409); assert.ok(dup.body.error.fields.sku);
    const edited = await as(admin, api.put(P + '/admin/productos/' + coca.id_producto)).send(base({ nombre: coca.nombre, sku: coca.sku, precio_base: '1.50', categorias: [mixers.id_categoria] })).expect(200);
    assert.equal(edited.body.data.precio_base, '1.50');
    const reloaded = await get('/admin/productos/' + coca.id_producto);
    assert.equal(reloaded.data.precio_base, '1.50');
    assert.equal(reloaded.data.proveedores_detalle.length, 1);
    const list = await get('/admin/productos?q=' + encodeURIComponent('coca-' + s));
    assert.equal(list.meta.total, 1);
    // API pública: producto comercial, presentación, precio y disponibilidad, sin costos ni proveedores.
    const pub = (await api.get(P + '/productos/' + coca.id_producto).expect(200)).body.data;
    assert.deepEqual(Object.keys(pub).sort(), ['category', 'description', 'id', 'image', 'name', 'occasions', 'packUnits', 'price', 'size', 'stock'].sort());
    assert.equal(pub.size, 'Botella 500 ml'); assert.equal(pub.stock, 0);
  });

  const receive = async (product, lots) => {
    const order = await post('/admin/operaciones/compra-recibida', { solicitud: randomUUID(), id_proveedor: supplier.id_proveedor, solo_orden: true,
      items: [{ id_producto: product, cantidad: lots.reduce((n, l) => n + l.cantidad, 0), costo: '0.60' }] });
    const { rows: [line] } = await pool.query('SELECT id_detalle_compra FROM detalle_compra WHERE id_compra=$1', [order.id_compra]);
    for (const lot of lots) {
      await post('/admin/operaciones/recibir', { id_compra: order.id_compra, id_ubicacion: location.id_ubicacion,
        items: [{ id_detalle_compra: line.id_detalle_compra, cantidad: lot.cantidad, lote: lot.lote }] });
    }
  };

  await t.test('recepción: un producto con caducidad exige lote y no acepta lotes vencidos', async () => {
    const order = await post('/admin/operaciones/compra-recibida', { solicitud: randomUUID(), id_proveedor: supplier.id_proveedor, solo_orden: true, items: [{ id_producto: coca.id_producto, cantidad: 1, costo: '0.60' }] });
    const { rows: [line] } = await pool.query('SELECT id_detalle_compra FROM detalle_compra WHERE id_compra=$1', [order.id_compra]);
    await post('/admin/operaciones/recibir', { id_compra: order.id_compra, id_ubicacion: location.id_ubicacion, items: [{ id_detalle_compra: line.id_detalle_compra, cantidad: 1 }] }, 422);
    await post('/admin/operaciones/recibir', { id_compra: order.id_compra, id_ubicacion: location.id_ubicacion,
      items: [{ id_detalle_compra: line.id_detalle_compra, cantidad: 1, lote: { codigo_lote: 'MAL-' + s, fecha_caducidad: day(-3), fecha_ingreso: day(-10) } }] }, 409);
  });

  await t.test('FEFO: Coca-Cola prioriza el lote que vence antes aunque haya ingresado después', async () => {
    await receive(coca.id_producto, [
      { cantidad: 10, lote: { codigo_lote: 'CC-A-' + s, fecha_ingreso: day(-20), fecha_caducidad: day(90) } },
      { cantidad: 10, lote: { codigo_lote: 'CC-B-' + s, fecha_ingreso: day(-5), fecha_caducidad: day(30) } },
      { cantidad: 4, lote: { codigo_lote: 'CC-V-' + s, fecha_ingreso: day(-60), fecha_caducidad: day(5) } },
    ]);
    // Simula el paso del tiempo: el lote CC-V venció ayer (nunca debe asignarse).
    await pool.query('UPDATE lote SET fecha_caducidad=$1 WHERE codigo_lote=$2', [day(-1), 'CC-V-' + s]);
    const detail = (await get('/admin/productos/' + coca.id_producto)).data;
    assert.equal(detail.disponible, 20);
    assert.equal(detail.vencido, 4);
    assert.ok(detail.estado_catalogo.alertas.some(a => a.codigo === 'LOTE_VENCIDO'));
    assert.equal((await api.get(P + '/productos/' + coca.id_producto)).body.data.stock, 20);
  });

  const checkout = (items, token = client, key) => as(token, api.post(P + '/pedidos')).set(key ? { 'Idempotency-Key': key } : {}).send({
    items, modalidad_entrega: 'retiro', metodo_pago: 'efectivo', sucursal: location.id_almacen ?? undefined,
    facturacion: { nombre: 'Cliente Prueba', direccion: 'Quito', email: 'cliente@example.test', documento: '1710034065' },
  });
  const { rows: [warehouse] } = await pool.query('SELECT id_almacen FROM ubicacion WHERE id_ubicacion=$1', [location.id_ubicacion]);
  location.id_almacen = warehouse.id_almacen;

  let cocaOrder;
  await t.test('pedido idempotente: doble clic con la misma clave crea un solo pedido y reserva por FEFO', async () => {
    const key = randomUUID();
    const before = (await pool.query('SELECT count(*)::int n FROM pedido')).rows[0].n;
    const [a, b] = await Promise.all([checkout([{ id_producto: coca.id_producto, cantidad: 3 }], client, key), checkout([{ id_producto: coca.id_producto, cantidad: 3 }], client, key)]);
    assert.equal(a.status, 201, JSON.stringify(a.body)); assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(String(a.body.data.id_pedido), String(b.body.data.id_pedido));
    assert.equal((await pool.query('SELECT count(*)::int n FROM pedido')).rows[0].n, before + 1);
    cocaOrder = a.body.data.id_pedido;
    const order = (await get('/admin/pedidos/' + cocaOrder)).data;
    assert.deepEqual(order.detalles[0].reservas.map(r => r.lote), ['CC-B-' + s]);
    assert.deepEqual(order.acciones.map(x => x.destino).sort(), ['Anulado', 'Despachado', 'Pagado']);
    await as(other, api.get(P + '/pedidos/' + cocaOrder)).expect(404);
  });

  await t.test('FIFO: el whisky sale por fecha de ingreso aunque otro lote venza antes', async () => {
    const whisky = await post('/admin/productos', base({ nombre: 'Whisky 12 años ' + s, sku: 'WHI-' + s, precio_base: '45.00', id_presentacion: bottle750.id_presentacion, categorias: [spirits.id_categoria] }));
    assert.equal(whisky.politica, 'FIFO');
    await receive(whisky.id_producto, [
      { cantidad: 3, lote: { codigo_lote: 'W-1-' + s, fecha_ingreso: day(-30), fecha_caducidad: day(800) } },
      { cantidad: 3, lote: { codigo_lote: 'W-2-' + s, fecha_ingreso: day(-10), fecha_caducidad: day(400) } },
    ]);
    const r = await checkout([{ id_producto: whisky.id_producto, cantidad: 2 }]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const order = (await get('/admin/pedidos/' + r.body.data.id_pedido)).data;
    assert.deepEqual(order.detalles[0].reservas.map(x => x.lote), ['W-1-' + s]);
    // Cambiar la política del producto a FEFO invierte la prioridad en los siguientes pedidos.
    await as(admin, api.patch(P + '/admin/inventario/' + whisky.id_producto + '/rotacion')).send({ rotacion: 'FEFO' }).expect(200);
    const r2 = await checkout([{ id_producto: whisky.id_producto, cantidad: 1 }]);
    assert.deepEqual((await get('/admin/pedidos/' + r2.body.data.id_pedido)).data.detalles[0].reservas.map(x => x.lote), ['W-2-' + s]);
  });

  await t.test('baja por caducidad: descuenta del lote correcto, actualiza disponibilidad y crea el Kardex en una transacción', async () => {
    const detail = (await get('/admin/productos/' + coca.id_producto)).data;
    const expired = detail.lotes.find(l => l.codigo_lote === 'CC-V-' + s);
    const valid = detail.lotes.find(l => l.codigo_lote === 'CC-A-' + s);
    const reasons = (await get('/admin/opciones/motivos')).data;
    const caducidad = reasons.find(r => r.codigo === 'CADUCIDAD');
    await post('/admin/inventario/ajustes', { id_existencia: valid.id_existencia, id_motivo_ajuste: caducidad.value, cantidad: 1, observacion: 'Intento sobre lote vigente' }, 409);
    const tooMany = await as(admin, api.post(P + '/admin/inventario/ajustes')).send({ id_existencia: expired.id_existencia, id_motivo_ajuste: caducidad.value, cantidad: 9, observacion: 'Cantidad excesiva' }).expect(422);
    assert.ok(tooMany.body.error.fields.cantidad);
    const key = randomUUID();
    const body = { id_existencia: expired.id_existencia, id_motivo_ajuste: caducidad.value, cantidad: 4, observacion: 'Lote CC-V vencido retirado de percha y enviado a destrucción' };
    const first = await post('/admin/inventario/ajustes', body, 201, admin, { 'Idempotency-Key': key });
    const again = await post('/admin/inventario/ajustes', body, 201, admin, { 'Idempotency-Key': key });
    assert.equal(again.id_ajuste, first.id_ajuste); assert.equal(again.repetida, true);
    const after = (await get('/admin/productos/' + coca.id_producto)).data;
    assert.equal(after.vencido, 0);
    assert.equal(after.disponible, 17);
    const kardex = await get(`/admin/kardex?producto=${coca.id_producto}&motivo=CADUCIDAD`);
    assert.equal(kardex.meta.total, 1);
    const row = kardex.data[0];
    assert.equal(row.movimiento, 'Salida por caducidad');
    assert.equal(row.motivo, 'Caducidad');
    assert.equal(row.unidades, -4);
    assert.equal(row.codigo_lote, 'CC-V-' + s);
    assert.equal(row.fecha_efectiva, day(0));
    assert.equal(row.saldo, 20);
    assert.equal(row.responsable, 'Admin RDA3 ' + s);
    assert.match(row.observacion, /destrucción/);
    assert.match(row.referencia, /^Ajuste #\d+/);
    // Filtros por lote y por fechas.
    assert.equal((await get(`/admin/kardex?producto=${coca.id_producto}&lote=${expired.id_lote}`)).meta.total, 2);
    assert.equal((await get(`/admin/kardex?producto=${coca.id_producto}&desde=${day(1)}`)).meta.total, 0);
  });

  await t.test('corrección compensatoria: el movimiento original se conserva y queda enlazado', async () => {
    const detail = (await get('/admin/productos/' + coca.id_producto)).data;
    const lot = detail.lotes.find(l => l.codigo_lote === 'CC-A-' + s);
    const reasons = (await get('/admin/opciones/motivos')).data;
    const breakage = await post('/admin/inventario/ajustes', { id_existencia: lot.id_existencia, id_motivo_ajuste: reasons.find(r => r.codigo === 'ROTURA').value, cantidad: 2, observacion: 'Se registraron 2 botellas rotas' });
    const fix = await post(`/admin/kardex/${breakage.id_movimiento}/correccion`, { cantidad: 1, observacion: 'Solo una botella estaba rota; la otra se recuperó' });
    assert.equal(fix.corrige, breakage.id_movimiento);
    await post(`/admin/kardex/${breakage.id_movimiento}/correccion`, { cantidad: 5, observacion: 'Excede lo pendiente' }, 422);
    const rows = (await get(`/admin/kardex?producto=${coca.id_producto}&lote=${lot.id_lote}`)).data;
    const original = rows.find(r => r.id === breakage.id_movimiento);
    assert.equal(original.unidades, -2);
    assert.equal(original.corregido_por, fix.id_movimiento);
    assert.equal(rows.find(r => r.id === fix.id_movimiento).id_movimiento_corregido, breakage.id_movimiento);
  });

  await t.test('pedido: transiciones válidas, rechazo de inválidas, reintento y salida en Kardex', async () => {
    const path = `/admin/pedidos/${cocaOrder}/transicion`;
    await post(path, { destino: 'Entregado' }, 409);
    await post(path, { destino: 'Anulado' }, 422);
    const key = randomUUID();
    const paid = await post(path, { destino: 'Pagado', referencia: 'CAJA-' + s }, 200, admin, { 'Idempotency-Key': key });
    assert.equal(paid.estado, 'Pagado');
    assert.equal((await post(path, { destino: 'Pagado' }, 200, admin, { 'Idempotency-Key': key })).repetida, true);
    assert.equal((await pool.query('SELECT count(*)::int n FROM pago WHERE id_pedido=$1', [cocaOrder])).rows[0].n, 1);
    await post(path, { destino: 'Despachado' }, 200);
    const kardex = (await get(`/admin/kardex?producto=${coca.id_producto}&tipo=${encodeURIComponent('Salida por venta')}`)).data;
    assert.equal(kardex[0].referencia, 'Pedido #' + cocaOrder); assert.equal(kardex[0].unidades, -3); assert.equal(kardex[0].codigo_lote, 'CC-B-' + s);
    // Kardex con costo: la salida se valora al costo de compra del lote CC-B (0,60 por botella).
    assert.equal(Number(kardex[0].costo_unitario), 0.6); assert.equal(Number(kardex[0].costo_total), 1.8);
    const entries = (await get(`/admin/kardex?producto=${coca.id_producto}&tipo=${encodeURIComponent('Entrada por compra')}`)).data;
    assert.ok(entries.length >= 3 && entries.every(e => Number(e.costo_unitario) === 0.6 && Number(e.costo_total) === e.cantidad * 0.6));
    await post(path, { destino: 'Anulado', motivo: 'Cliente desistió de la compra' }, 409);
    await post(path, { destino: 'Entregado', receptor: 'Cliente Prueba' }, 200);
    const detail = (await get('/admin/pedidos/' + cocaOrder)).data;
    assert.equal(detail.estado, 'Entregado'); assert.deepEqual(detail.acciones, []);
    assert.ok(detail.auditoria.some(a => a.accion === 'transicion:Pagado' && a.responsable === 'Admin RDA3 ' + s));
  });

  await t.test('cancelación y falta de stock: libera reservas y no deja pedidos parciales', async () => {
    const before = (await pool.query('SELECT count(*)::int n FROM pedido')).rows[0].n;
    const none = await checkout([{ id_producto: coca.id_producto, cantidad: 99 }]);
    assert.equal(none.status, 409);
    assert.equal((await pool.query('SELECT count(*)::int n FROM pedido')).rows[0].n, before);
    const r = await checkout([{ id_producto: coca.id_producto, cantidad: 2 }]);
    const id = r.body.data.id_pedido;
    const stockBefore = (await api.get(P + '/productos/' + coca.id_producto)).body.data.stock;
    await as(client, api.post(`${P}/pedidos/${id}/cancelacion`)).expect(200);
    await as(client, api.post(`${P}/pedidos/${id}/cancelacion`)).expect(200);
    assert.equal((await api.get(P + '/productos/' + coca.id_producto)).body.data.stock, stockBefore + 2);
    const invoices = (await get('/admin/facturas?q=WEB-' + id)).data;
    assert.equal(invoices[0].estado, 'Anulada'); assert.equal(invoices[0].nota_credito, 'NC-WEB-' + id);
  });

  await t.test('factura: anulación con nota de crédito, sin repetir, y refacturación', async () => {
    const r = await checkout([{ id_producto: coca.id_producto, cantidad: 1 }]);
    const id = r.body.data.id_pedido;
    const bill = (await get('/admin/facturas?q=WEB-' + id)).data[0];
    assert.deepEqual(bill.acciones.map(a => a.destino), ['Anulada']);
    await post(`/admin/facturas/${bill.id_factura}/anulacion`, { motivo: 'x' }, 422);
    const voided = await post(`/admin/facturas/${bill.id_factura}/anulacion`, { motivo: 'Datos fiscales incorrectos del cliente' }, 200);
    assert.equal(voided.nota_credito, 'NC-WEB-' + id);
    await post(`/admin/facturas/${bill.id_factura}/anulacion`, { motivo: 'Segundo intento de anulación' }, 409);
    const { rows: [billing] } = await pool.query('SELECT id_datos_facturacion FROM factura WHERE id_factura=$1', [bill.id_factura]);
    const reissued = await post('/admin/operaciones/facturar', { id_pedido: id, id_datos_facturacion: billing.id_datos_facturacion, numero: 'REF-' + s, impuestos: [] });
    assert.equal(reissued.numero, 'REF-' + s);
  });

  await t.test('compuestos: caja Zhumir x12 (4 Coco, 4 Pink, 4 Maracuyá) armada al vender y con stock propio', async () => {
    const flavor = async (name, units) => {
      const p = await post('/admin/productos', base({ nombre: `Zhumir ${name} 700 ml ${s}`, sku: `ZH-${name.slice(0, 3).toUpperCase()}-${s}`, precio_base: '7.50', id_presentacion: bottle750.id_presentacion, categorias: [spirits.id_categoria],
        stock_inicial: { cantidad: units, id_ubicacion: location.id_ubicacion } }));
      return p.id_producto;
    };
    const coco = await flavor('Coco', 10), pink = await flavor('Pink', 6), maracuya = await flavor('Maracuya', 5);
    const parts = [coco, pink, maracuya].map(id_componente => ({ id_componente, cantidad: 4 }));
    const kit = await post('/admin/productos', base({ nombre: 'Caja surtida Zhumir x12 ' + s, sku: 'ZH-KIT-' + s, precio_base: '85.00', id_presentacion: box.id_presentacion,
      tipo: 'compuesto', modo_compuesto: 'armar_al_vender', componentes: parts }));
    // Disponibilidad limitada por el sabor con menos unidades suficientes: min(10/4, 6/4, 5/4) = 1.
    assert.equal(kit.disponible, 1);
    assert.equal(kit.armables, 1);
    const pub = (await api.get(P + '/productos/' + kit.id_producto)).body.data;
    assert.equal(pub.stock, 1); assert.ok(!('componentes' in pub) && !('proveedores' in pub));
    const sold = await checkout([{ id_producto: kit.id_producto, cantidad: 1 }]);
    assert.equal(sold.status, 201, JSON.stringify(sold.body));
    assert.equal((await checkout([{ id_producto: kit.id_producto, cantidad: 1 }])).status, 409);
    const order = (await get('/admin/pedidos/' + sold.body.data.id_pedido)).data;
    assert.equal(order.detalles[0].reservas.length, 3);
    await post(`/admin/pedidos/${order.id_pedido}/transicion`, { destino: 'Despachado' }, 200);
    const cocoKardex = (await get(`/admin/kardex?producto=${coco}&tipo=${encodeURIComponent('Salida por venta')}`)).data;
    assert.equal(cocoKardex[0].unidades, -4); assert.equal(cocoKardex[0].saldo, 6);

    // Caja con stock propio: el negocio la arma (salida de componentes + ingreso de la caja).
    const ready = await post('/admin/productos', base({ nombre: 'Caja Zhumir armada x12 ' + s, sku: 'ZH-ARM-' + s, precio_base: '84.00', id_presentacion: box.id_presentacion,
      tipo: 'compuesto', modo_compuesto: 'stock_propio', componentes: parts }));
    assert.equal(ready.disponible, 0);
    const short = await as(admin, api.post(P + '/admin/inventario/armado')).send({ id_producto: ready.id_producto, id_ubicacion: location.id_ubicacion, cantidad: 1 }).expect(409);
    assert.match(short.body.error.message, /Pink 700 ml \w+: faltan 2 de 4/);
    for (const [id, n] of [[pink, 2], [maracuya, 3]]) {
      await post('/admin/inventario/ajustes', { id_producto: id, id_ubicacion: location.id_ubicacion, id_motivo_ajuste: (await get('/admin/opciones/motivos')).data.find(r => r.codigo === 'SOBRANTE').value, cantidad: n, observacion: 'Botellas halladas en conteo' });
    }
    const built = await post('/admin/inventario/armado', { id_producto: ready.id_producto, id_ubicacion: location.id_ubicacion, cantidad: 1 }, 201, admin, { 'Idempotency-Key': randomUUID() });
    assert.equal(built.saldo_producto, 1);
    // Estos sabores entraron por stock inicial y ajuste (sin costo de compra): la caja queda «sin costo», no con un costo parcial.
    const builtEntry = (await get(`/admin/kardex?producto=${ready.id_producto}&tipo=${encodeURIComponent('Entrada por armado')}`)).data[0];
    assert.equal(builtEntry.codigo_lote, 'ARM-' + built.id_armado); assert.equal(builtEntry.costo_unitario, null);
    const cocoAfterBuild = (await get('/admin/productos/' + coco)).data.existencia;
    assert.equal(cocoAfterBuild, 2);
    const boxOrder = await checkout([{ id_producto: ready.id_producto, cantidad: 1 }]);
    assert.equal(boxOrder.status, 201);
    await post(`/admin/pedidos/${boxOrder.body.data.id_pedido}/transicion`, { destino: 'Despachado' }, 200);
    // Al vender la caja armada no se vuelven a descontar componentes.
    assert.equal((await get('/admin/productos/' + coco)).data.existencia, cocoAfterBuild);
    const boxKardex = (await get('/admin/kardex?producto=' + ready.id_producto)).data.map(r => r.movimiento);
    assert.deepEqual(boxKardex, ['Salida por venta', 'Entrada por armado']);

    // Caja comprada ya armada al proveedor: entra como existencia de la caja.
    await receive(ready.id_producto, [{ cantidad: 2, lote: { codigo_lote: 'PROV-' + s } }]);
    assert.equal((await get('/admin/productos/' + ready.id_producto)).data.disponible, 2);
  });

  await t.test('despacho a domicilio desde el panel: tarifa estándar y ventana por defecto', async () => {
    const tariffs = (await get('/admin/opciones/tarifas_delivery')).data;
    assert.ok(tariffs[0]?.estandar && /USD 3\.00$/.test(tariffs[0].label), 'la tarifa estándar de USD 3,00 va primero');
    const home = await as(client, api.post(P + '/pedidos')).send({ items: [{ id_producto: coca.id_producto, cantidad: 1 }],
      modalidad_entrega: 'delivery', metodo_pago: 'tarjeta', direccion: 'Calle de prueba 9', ciudad: 'Quito',
      facturacion: { nombre: 'Cliente Prueba', direccion: 'Quito', email: 'cliente@example.test', documento: '1710034065' } });
    assert.equal(home.status, 201, JSON.stringify(home.body));
    const id = home.body.data.id_pedido, path = `/admin/pedidos/${id}/transicion`;
    await post(path, { destino: 'Pagado' }, 200);
    await post(path, { destino: 'Despachado' }, 422);
    // Instalación limpia: el transportista estándar existe gracias a la migración.
    const carrier = { id_transportista: (await get('/admin/opciones/transportistas')).data.find(c => c.label === 'Reparto MICHOKS' && c.activo).value };
    const later = new Date(Date.now() + 7200000).toISOString(), sooner = new Date(Date.now() + 3600000).toISOString();
    await post(path, { destino: 'Despachado', id_transportista: carrier.id_transportista, ventana_inicio: later, ventana_fin: sooner }, 422);
    // Antes: «Delivery requiere dirección propia, tarifa vigente y ventana horaria» aunque el formulario no pedía esos datos.
    await post(path, { destino: 'Despachado', id_transportista: carrier.id_transportista, guia: 'G-' + s }, 200);
    const { rows: [route] } = await pool.query(`SELECT d.costo_acordado::text, d.direccion_entrega_snapshot,
        extract(epoch FROM d.ventana_fin - d.ventana_inicio)::int AS segundos FROM delivery d JOIN envio e USING(id_envio) WHERE e.id_pedido=$1`, [id]);
    assert.deepEqual(route, { costo_acordado: '3.00', direccion_entrega_snapshot: 'Calle de prueba 9', segundos: 7200 });
    await post(path, { destino: 'Entregado', receptor: 'Cliente Prueba' }, 200);
  });

  await t.test('publicación y eliminación: oculto explica la causa; con historial se desactiva', async () => {
    const hidden = await as(admin, api.put(P + '/admin/productos/' + coca.id_producto)).send(base({ nombre: coca.nombre, sku: coca.sku, precio_base: '1.50', publicado: false, categorias: [mixers.id_categoria] })).expect(200);
    assert.equal(hidden.body.data.estado_catalogo.visible, false);
    assert.ok(hidden.body.data.estado_catalogo.faltantes.some(f => f.codigo === 'NO_PUBLICADO'));
    await api.get(P + '/productos/' + coca.id_producto).expect(404);
    const removed = await as(admin, api.delete(P + '/admin/productos/' + coca.id_producto)).expect(200);
    assert.equal(removed.body.data.accion, 'desactivado');
    const fresh = await post('/admin/productos', base({ nombre: 'Producto sin historia ' + s, sku: 'TMP-' + s }));
    const gone = await as(admin, api.delete(P + '/admin/productos/' + fresh.id_producto)).expect(200);
    assert.equal(gone.body.data.accion, 'eliminado');
    await get('/admin/productos/' + fresh.id_producto, admin, 404);
    const sup = await as(admin, api.delete(P + '/admin/proveedores/' + supplier.id_proveedor)).expect(200);
    assert.equal(sup.body.data.accion, 'desactivado');
    // El valor histórico del proveedor desactivado se conserva en el producto que ya lo usaba.
    assert.equal((await get('/admin/productos/' + coca.id_producto)).data.proveedores_detalle[0].activo, false);
  });

  await t.test('resumen del panel y sesión revocable', async () => {
    const dash = (await get('/admin/resumen')).data;
    for (const k of ['en_venta', 'agotados', 'ocultos', 'lotes_vencidos', 'pedidos_por_atender']) assert.equal(typeof dash[k], 'number');
    // La consulta por conjuntos debe dar lo mismo que las funciones de referencia evaluadas producto por producto.
    const { rows: [ref] } = await pool.query(`SELECT
      count(*) FILTER (WHERE michoks_ext.visible_en_tienda(id_producto) AND michoks_ext.disponible(id_producto)>=1)::int AS en_venta,
      count(*) FILTER (WHERE michoks_ext.visible_en_tienda(id_producto) AND michoks_ext.disponible(id_producto)<1)::int AS agotados,
      count(*) FILTER (WHERE activo AND NOT michoks_ext.visible_en_tienda(id_producto))::int AS ocultos,
      count(*) FILTER (WHERE NOT activo)::int AS inactivos FROM michoks.producto`);
    assert.deepEqual({ en_venta: dash.en_venta, agotados: dash.agotados, ocultos: dash.ocultos, inactivos: dash.inactivos }, ref);
    assert.ok(dash.agotados > 0 && dash.en_venta > 0, 'el escenario de prueba cubre productos en venta y agotados');
    const { rows: [session] } = await pool.query(`SELECT s.id_sesion FROM sesion s JOIN usuario u USING(id_usuario) WHERE u.nombre_usuario=$1 AND s.revocada_en IS NULL ORDER BY s.id_sesion DESC LIMIT 1`, ['otro_' + s]);
    await post(`/admin/sesiones/${session.id_sesion}/revocacion`, {}, 200);
    await as(other, api.get(P + '/auth/me')).expect(401);
  });

  await t.test('compras con nombres de negocio y selector de todos los productos', async () => {
    const purchases = await get('/admin/compras?limit=5');
    assert.ok(purchases.meta.total >= 1);
    const first = purchases.data[0];
    assert.equal(typeof first.proveedor, 'string');
    assert.ok(first.lineas.every(l => typeof l.producto === 'string' && 'recibido' in l && 'costo_unitario' in l));
    const all = (await get('/admin/opciones/productos')).data;
    assert.ok(all.some(o => o.tipo === 'compuesto') && all.some(o => o.tipo === 'simple'));
    await get('/admin/compras?estado=inexistente', admin, 422);
  });
});
