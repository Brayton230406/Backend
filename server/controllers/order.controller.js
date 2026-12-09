import * as orders from '../models/order.model.js';
import * as cart from '../models/cart.model.js';
import { ok, items, id, text, HttpError } from '../lib/http.js';
import { invoiceDocument } from '../repositories/invoice-document.repository.js';
export async function create(req,res) {
  const b=req.body || {};
  const customer = req.user.roles.includes('administrador') && b.id_cliente ? id(b.id_cliente) : req.user.id_cliente;
  if (!customer) throw new HttpError(422, 'Indica el cliente para registrar el pedido.');
  if (!['retiro','delivery','coordinar'].includes(b.modalidad_entrega)) throw new HttpError(422,'Modalidad de entrega inválida.');
  const key=req.get('Idempotency-Key');
  if(key && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) throw new HttpError(422,'Clave de solicitud inválida.');
  const input={clave:key || null,actor:req.user.id_usuario,items:items(b.items),desde_carrito:b.desde_carrito === true,modalidad_entrega:b.modalidad_entrega,observacion:b.observacion ? text(b.observacion,'Observación',1000) : null};
  if (b.modalidad_entrega==='delivery') { input.direccion=text(b.direccion,'Dirección',300); input.ciudad=text(b.ciudad,'Ciudad',100); }
  if (b.facturacion || b.modalidad_entrega==='delivery' || b.metodo_pago) {
    const f=b.facturacion || {};
    input.billing={name:text(f.nombre,'Nombre fiscal'),address:text(f.direccion,'Dirección fiscal',300),email:text(f.email,'Correo',254),document:text(f.documento,'Documento',30)};
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.billing.email) || !/^[A-Za-z0-9-]{5,30}$/.test(input.billing.document)) throw new HttpError(422,'Revisa el correo y el documento de facturación.');
    input.method=b.metodo_pago;
    if (!['efectivo','tarjeta'].includes(input.method) || (b.modalidad_entrega==='delivery' && input.method!=='tarjeta')) throw new HttpError(422,'Selecciona un medio de pago válido.');
    if(b.modalidad_entrega==='retiro') input.branch=id(b.sucursal);
  }
  ok(res,await orders.create(customer,input),201);
}
export async function list(req,res) { ok(res,await orders.list(req.user.id_cliente)); }
export async function detail(req,res) { ok(res,await orders.detail(req.user.id_cliente,id(req.params.id),req.user.roles.includes('administrador'))); }
export async function cancel(req,res) { const motivo=req.body?.motivo ? text(req.body.motivo,'Motivo',300) : 'Cancelado por el cliente'; ok(res,await orders.cancel(req.user.id_cliente,id(req.params.id),req.user.id_usuario,motivo)); }
export async function getCart(req,res) { ok(res,await cart.get(req.user.id_cliente)); }
function cartItems(value) {
  return Array.isArray(value) && !value.length ? [] : items(value);
}
export async function putCart(req,res) {
  const { items: selection, previos } = req.body || {};
  ok(res, await cart.replace(req.user.id_cliente, cartItems(selection),
    previos === undefined ? undefined : cartItems(previos)));
}

export async function listAll(req, res) {
  const limit = Number(req.query.limit ?? 10), offset = Number(req.query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    throw new HttpError(422, 'Paginación inválida.');
  const {rows,total} = await orders.listAll(limit,offset);
  ok(res, rows, 200, {total,limit,offset});
}

export async function branches(req,res){ok(res,await orders.branches());}

export async function simulatePayment(req,res){ok(res,await orders.simulatePayment(req.user.id_cliente,id(req.params.id),req.user.id_usuario));}

/** Factura del propio pedido del cliente, disponible cuando está pagada. */
export async function invoice(req,res){ok(res,await invoiceDocument({id_pedido:id(req.params.id),customer:req.user.id_cliente}));}
