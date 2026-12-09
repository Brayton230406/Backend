// Pruebas unitarias de reglas puras: formulario de productos y diagnóstico de publicación.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProduct } from '../lib/product-rules.js';
import { catalogStatus } from '../lib/catalog-status.js';

const valid = { nombre: 'Coca-Cola 500 ml', sku: 'coca-500', id_marca: '1', id_presentacion: '2', precio_base: '1,25', proveedores: [{ id_proveedor: '3', costo: '0.60' }] };
const fieldsOf = fn => { try { fn(); } catch (error) { return error.fields; } return {}; };

test('producto válido se normaliza (SKU en mayúsculas, decimal con punto, publicado por defecto)', () => {
  const p = validateProduct(valid);
  assert.equal(p.sku, 'COCA-500'); assert.equal(p.precio_base, '1.25'); assert.equal(p.publicado, true); assert.equal(p.tipo, 'simple');
});
test('obligatoriedad, longitud, formato y rango devuelven error por campo', () => {
  const f = fieldsOf(() => validateProduct({ nombre: 'ab', sku: 'con espacio', precio_base: '1.999' }));
  assert.ok(f.nombre && f.sku && f.id_marca && f.id_presentacion && f.precio_base);
  assert.ok(fieldsOf(() => validateProduct({ ...valid, nombre: 'x'.repeat(181) })).nombre);
  assert.ok(fieldsOf(() => validateProduct({ ...valid, precio_base: '0' })).precio_base, 'publicado exige precio > 0');
  assert.doesNotThrow(() => validateProduct({ ...valid, precio_base: '0', publicado: false }));
});
test('SKU automático al crear y empaque del proveedor con su precio', () => {
  assert.equal(validateProduct({ ...valid, sku: '' }, { creating: true }).sku, null, 'al crear, el servidor asigna MCH-####');
  assert.ok(fieldsOf(() => validateProduct({ ...valid, sku: '' })).sku, 'al editar el SKU sigue siendo obligatorio');
  const p = validateProduct({ ...valid, proveedores: [{ id_proveedor: '3', id_empaque: '2', costo_empaque: '5,40' }] });
  assert.deepEqual(p.proveedores[0], { id_proveedor: '3', id_empaque: '2', costo_empaque: '5.40', costo: null, codigo_proveedor: null });
  const f = fieldsOf(() => validateProduct({ ...valid, proveedores: [{ id_proveedor: '3', id_empaque: 'x', costo_empaque: '' }] }));
  assert.ok(f['proveedores.0.id_empaque'] && f['proveedores.0.costo_empaque']);
});
test('relaciones: proveedores y categorías sin duplicados', () => {
  assert.ok(fieldsOf(() => validateProduct({ ...valid, proveedores: [{ id_proveedor: '3', costo: '1' }, { id_proveedor: '3', costo: '2' }] }))['proveedores.1.id_proveedor']);
  assert.ok(fieldsOf(() => validateProduct({ ...valid, categorias: ['1', '1'] })).categorias);
  assert.ok(fieldsOf(() => validateProduct({ ...valid, proveedores: [{ id_proveedor: '3', costo: '-1' }] }))['proveedores.0.costo']);
});
test('compuesto exige modo y componentes enteros no repetidos', () => {
  assert.ok(fieldsOf(() => validateProduct({ ...valid, tipo: 'compuesto' })).modo_compuesto);
  const f = fieldsOf(() => validateProduct({ ...valid, tipo: 'compuesto', modo_compuesto: 'armar_al_vender', componentes: [{ id_componente: '5', cantidad: 4 }, { id_componente: '5', cantidad: 1.5 }] }));
  assert.ok(f['componentes.1.id_componente'] && f['componentes.1.cantidad']);
  const ok = validateProduct({ ...valid, tipo: 'compuesto', modo_compuesto: 'stock_propio', componentes: [{ id_componente: '5', cantidad: 4 }, { id_componente: '6', cantidad: 4 }] });
  assert.equal(ok.componentes.length, 2);
});
test('stock inicial: ubicación obligatoria y caducidad futura', () => {
  const f = fieldsOf(() => validateProduct({ ...valid, stock_inicial: { cantidad: 5, lote: { codigo_lote: 'L1', fecha_caducidad: '2020-01-01' } } }, { creating: true }));
  assert.ok(f['stock_inicial.id_ubicacion'] && f['stock_inicial.lote.fecha_caducidad']);
});

const base = { activo: true, publicado: true, precio_base: '10', presentacion: 'Botella 750 ml', presentacion_cantidad: '750', tipo: 'simple',
  componentes: 0, componentes_inactivos: 0, disponible: 5, existencia: 5, vencido: 0, reservado: 0, sin_lote: 0, categorias: ['Whisky'], proveedores: [{}] };
test('publicación: en venta, agotado, oculto e inactivo con causa y acción', () => {
  assert.deepEqual([catalogStatus(base).etiqueta, catalogStatus(base).comprable], ['En venta', true]);
  const sold = catalogStatus({ ...base, disponible: 0, existencia: 3, vencido: 3 });
  assert.equal(sold.etiqueta, 'Agotado'); assert.equal(sold.visible, true);
  assert.match(sold.faltantes[0].mensaje, /vencido/); assert.ok(sold.alertas.some(a => a.codigo === 'LOTE_VENCIDO'));
  const hidden = catalogStatus({ ...base, publicado: false });
  assert.equal(hidden.etiqueta, 'Oculto'); assert.equal(hidden.faltantes[0].codigo, 'NO_PUBLICADO'); assert.ok(hidden.faltantes[0].accion);
  assert.equal(catalogStatus({ ...base, activo: false }).etiqueta, 'Inactivo');
  assert.equal(catalogStatus({ ...base, tipo: 'compuesto', componentes: 0 }).visible, false);
  assert.ok(catalogStatus({ ...base, categorias: [] }).alertas.some(a => a.codigo === 'SIN_CATEGORIA'));
});
