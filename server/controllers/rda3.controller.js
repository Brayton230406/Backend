// Controladores del panel administrativo del RDA 3: validan la petición y delegan en los repositorios.
import { ok, id, text, HttpError } from '../lib/http.js';
import { validateProduct } from '../lib/product-rules.js';
import { isoDate, lotInput } from './operations.controller.js';
import * as products from '../repositories/admin-products.repository.js';
import * as inventory from '../repositories/admin-inventory.repository.js';
import * as orders from '../repositories/admin-orders.repository.js';
import * as catalogs from '../repositories/admin-catalogs.repository.js';
import { invoiceDocument } from '../repositories/invoice-document.repository.js';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function key(req) {
  const value = req.get('Idempotency-Key');
  if (value && !uuid.test(value)) throw new HttpError(422, 'Clave de solicitud inválida.');
  return value || null;
}
function page(req, max = 100) {
  const limit = Number(req.query.limit ?? 20), offset = Number(req.query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > max || !Number.isSafeInteger(offset) || offset < 0) throw new HttpError(422, 'Paginación inválida.');
  return { limit, offset };
}
function query(req, name, max = 120) {
  const value = req.query[name];
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > max) throw new HttpError(422, `Filtro ${name} inválido.`);
  return value.trim();
}
const optionalId = value => (value === undefined || value === null || value === '') ? null : id(value);
const positive = (value, name, { integer = false } = {}) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n)) || n > 99999999 || !/^\d+(\.\d{1,3})?$/.test(String(value)))
    throw new HttpError(422, 'Revisa los campos marcados.', { [name]: integer ? 'Indica unidades enteras mayores que cero.' : 'Indica una cantidad mayor que cero.' });
  return n;
};
const observation = (value, name = 'observacion', min = 5) => {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > 500)
    throw new HttpError(422, 'Revisa los campos marcados.', { [name]: `Escribe una explicación de ${min} a 500 caracteres.` });
  return value.trim();
};
const actor = req => req.user.id_usuario;

// Productos
export async function listProducts(req, res) {
  const estado = query(req, 'estado', 20);
  if (estado && !['visible', 'en_venta', 'agotado', 'oculto', 'inactivo', 'vencidos', 'compuestos'].includes(estado)) throw new HttpError(422, 'Estado inválido.');
  const { rows, total } = await products.list({ q: query(req, 'q'), estado, categoria: optionalId(req.query.categoria), proveedor: optionalId(req.query.proveedor), ...page(req) });
  ok(res, rows, 200, { total, ...page(req) });
}
export async function nextSku(req, res) { ok(res, await products.nextSku()); }
export async function getProduct(req, res) { ok(res, await products.get(id(req.params.id))); }
export async function createProduct(req, res) { ok(res, await products.save(null, validateProduct(req.body, { creating: true }), actor(req)), 201); }
export async function updateProduct(req, res) { ok(res, await products.save(id(req.params.id), validateProduct(req.body), actor(req))); }
export async function deleteProduct(req, res) { ok(res, await products.remove(id(req.params.id), actor(req))); }
export async function reactivateProduct(req, res) { ok(res, await products.reactivate(id(req.params.id), actor(req))); }

// Inventario y Kardex
export async function kardex(req, res) {
  const { rows, total } = await inventory.kardex({
    producto: optionalId(req.query.producto), lote: optionalId(req.query.lote),
    desde: isoDate(query(req, 'desde', 10), 'Desde'), hasta: isoDate(query(req, 'hasta', 10), 'Hasta'),
    tipo: query(req, 'tipo', 80), motivo: query(req, 'motivo', 30), ...page(req),
  });
  ok(res, rows, 200, { total, ...page(req) });
}
export async function lots(req, res) { ok(res, await inventory.lots(id(req.params.id))); }
export async function adjust(req, res) {
  const b = req.body || {};
  ok(res, await inventory.adjust({
    clave: key(req), id_existencia: optionalId(b.id_existencia), id_producto: optionalId(b.id_producto), id_ubicacion: optionalId(b.id_ubicacion),
    id_lote: optionalId(b.id_lote), lote: lotInput(b.lote), id_motivo_ajuste: id(b.id_motivo_ajuste), cantidad: positive(b.cantidad, 'cantidad'),
    direccion: b.direccion ?? null, fecha_efectiva: isoDate(b.fecha_efectiva, 'Fecha efectiva'), observacion: observation(b.observacion),
  }, actor(req)), 201);
}
export async function correct(req, res) {
  const b = req.body || {};
  ok(res, await inventory.correct(id(req.params.id), { clave: key(req), cantidad: b.cantidad == null || b.cantidad === '' ? null : positive(b.cantidad, 'cantidad'),
    observacion: observation(b.observacion) }, actor(req)), 201);
}
export async function assemble(req, res) {
  const b = req.body || {};
  ok(res, await inventory.assemble({ clave: key(req), id_producto: id(b.id_producto), id_ubicacion: id(b.id_ubicacion),
    cantidad: positive(b.cantidad, 'cantidad', { integer: true }), observacion: b.observacion ? observation(b.observacion) : null }, actor(req)), 201);
}

// Pedidos y facturas
const orderStates = ['Pendiente', 'Pagado', 'Despachado', 'Entregado', 'Anulado'];
export async function listOrders(req, res) {
  const estado = query(req, 'estado', 30);
  if (estado && !orderStates.includes(estado)) throw new HttpError(422, 'Estado de pedido inválido.');
  const { rows, total } = await orders.listOrders({ estado, q: query(req, 'q'), ...page(req) });
  ok(res, rows, 200, { total, ...page(req) });
}
export async function orderDetail(req, res) { ok(res, await orders.orderDetail(id(req.params.id))); }
export async function transitionOrder(req, res) {
  const b = req.body || {};
  if (!orderStates.includes(b.destino)) throw new HttpError(422, 'Estado de destino inválido.');
  ok(res, await orders.transitionOrder(id(req.params.id), {
    clave: key(req), destino: b.destino, motivo: b.motivo ? text(b.motivo, 'Motivo', 500) : null,
    id_transportista: optionalId(b.id_transportista), id_metodo_pago: optionalId(b.id_metodo_pago),
    referencia: b.referencia ? text(b.referencia, 'Referencia', 160) : null, guia: b.guia ? text(b.guia, 'Guía', 100) : null,
    receptor: b.receptor ? text(b.receptor, 'Receptor', 160) : null,
    id_tarifa_delivery: optionalId(b.id_tarifa_delivery), ventana_inicio: b.ventana_inicio || null, ventana_fin: b.ventana_fin || null,
  }, actor(req)));
}
export async function listInvoices(req, res) {
  const estado = query(req, 'estado', 30);
  if (estado && !['Emitida', 'Anulada'].includes(estado)) throw new HttpError(422, 'Estado de factura inválido.');
  const { rows, total } = await orders.listInvoices({ estado, q: query(req, 'q'), ...page(req) });
  ok(res, rows, 200, { total, ...page(req) });
}
/** Factura para ver e imprimir; solo cuando está pagada por completo. */
export async function invoice(req, res) { ok(res, await invoiceDocument({ id_factura: id(req.params.id) })); }
export async function annulInvoice(req, res) {
  ok(res, await orders.annulInvoice(id(req.params.id), { clave: key(req), motivo: observation(req.body?.motivo, 'motivo') }, actor(req)));
}

// Catálogos, proveedores y configuración
export async function options(req, res) { ok(res, await catalogs.options(req.params.name)); }
export async function suppliers(req, res) {
  const estado = query(req, 'estado', 10);
  if (estado && !['activos', 'inactivos'].includes(estado)) throw new HttpError(422, 'Estado inválido.');
  const { rows, total } = await catalogs.suppliers({ q: query(req, 'q'), estado, ...page(req) });
  ok(res, rows, 200, { total, ...page(req) });
}
export async function supplierProducts(req, res) { ok(res, await catalogs.supplierProducts(id(req.params.id))); }
export async function purchases(req, res) {
  const estado = query(req, 'estado', 20);
  if (estado && !['confirmada', 'parcial', 'recibida', 'borrador', 'anulada'].includes(estado)) throw new HttpError(422, 'Estado de compra inválido.');
  const { rows, total } = await catalogs.purchases({ estado, q: query(req, 'q'), ...page(req) });
  ok(res, rows, 200, { total, ...page(req) });
}
export async function removeSupplier(req, res) { ok(res, await catalogs.removeSupplier(id(req.params.id), actor(req))); }
export async function configList(req, res) { ok(res, await catalogs.configList(req.params.table)); }
export async function configCreate(req, res) { ok(res, await catalogs.configSave(req.params.table, null, req.body, actor(req)), 201); }
export async function configUpdate(req, res) { ok(res, await catalogs.configSave(req.params.table, id(req.params.id), req.body, actor(req))); }
export async function revokeSession(req, res) { ok(res, await catalogs.revokeSession(id(req.params.id), actor(req))); }
export async function dashboard(req, res) { ok(res, await catalogs.dashboard()); }
