import * as model from '../models/operations.model.js';
import { id,text,ok,HttpError } from '../lib/http.js';
const optionalId=v=>v ? id(v) : null;
const optionalText=(v,name,max)=>v ? text(v,name,max) : null;
export function isoDate(v,name){if(v==null||v==='')return null;if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v+'T00:00:00Z'))||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)throw new HttpError(422,name+': usa una fecha válida (AAAA-MM-DD).');return v;}
export function lotInput(l){if(!l)return null;if(typeof l!=='object')throw new HttpError(422,'Datos de lote inválidos.');const codigo_lote=l.codigo_lote==null||String(l.codigo_lote).trim()===''?null:text(l.codigo_lote,'Código de lote',80);if(codigo_lote!==null&&!/^[A-Za-z0-9._/-]{2,80}$/.test(codigo_lote))throw new HttpError(422,'Código de lote: usa letras, números, guiones o puntos.');return {codigo_lote,fecha_caducidad:isoDate(l.fecha_caducidad,'Fecha de caducidad'),fecha_ingreso:isoDate(l.fecha_ingreso,'Fecha de ingreso')};}
function decimal(v){if(!/^\d{1,12}(\.\d{1,3})?$/.test(String(v)) || Number(v)<=0)throw new HttpError(422,'Importe o cantidad positiva inválida.');return String(v);}
export async function invoice(req,res){
 const b=req.body;
 if(b.impuestos!==undefined && !Array.isArray(b.impuestos))throw new HttpError(422,'Impuestos debe ser una lista de identificadores.');
 ok(res,await model.invoice({id_pedido:id(b.id_pedido),id_datos_facturacion:id(b.id_datos_facturacion),numero:text(b.numero,'Número de factura',60),impuestos:(b.impuestos || []).map(id),actor:req.user.id_usuario}),201);
}
export async function payment(req,res){const b=req.body;if(!/^\d{1,12}(\.\d{1,2})?$/.test(String(b.importe)))throw new HttpError(422,'El importe admite hasta dos decimales.');ok(res,await model.payment({id_factura:id(b.id_factura),id_metodo_pago:id(b.id_metodo_pago),importe:decimal(b.importe),referencia:optionalText(b.referencia,'Referencia',160),actor:req.user.id_usuario}),201);}
export async function receive(req,res){
 const b=req.body;if(!Array.isArray(b.items)||!b.items.length||b.items.length>100)throw new HttpError(422,'La recepción requiere entre 1 y 100 detalles.');
 const seen=new Set();const items=b.items.map(r=>{const key=id(r.id_detalle_compra);if(seen.has(key))throw new HttpError(422,'Detalle repetido.');seen.add(key);return {id_detalle_compra:key,id_lote:optionalId(r.id_lote),lote:lotInput(r.lote),cantidad:decimal(r.cantidad)};}).sort((a,b)=>BigInt(a.id_detalle_compra)<BigInt(b.id_detalle_compra)?-1:1);
 ok(res,await model.receive({id_compra:id(b.id_compra),id_ubicacion:id(b.id_ubicacion),referencia:optionalText(b.referencia,'Referencia',100),items,actor:req.user.id_usuario}),201);
}
export async function dispatch(req,res){
 const b=req.body;const input={id_pedido:id(b.id_pedido),id_transportista:id(b.id_transportista),id_tarifa_delivery:optionalId(b.id_tarifa_delivery),id_repartidor:optionalId(b.id_repartidor),id_vehiculo:optionalId(b.id_vehiculo),guia:optionalText(b.guia,'Guía',100),ventana_inicio:b.ventana_inicio || null,ventana_fin:b.ventana_fin || null,actor:req.user.id_usuario};
 if(input.ventana_inicio && (!Number.isFinite(Date.parse(input.ventana_inicio)) || !Number.isFinite(Date.parse(input.ventana_fin)) || Date.parse(input.ventana_fin)<=Date.parse(input.ventana_inicio)))throw new HttpError(422,'Ventana horaria inválida.');
 ok(res,await model.dispatch(input),201);
}
export async function delivered(req,res){const b=req.body;ok(res,await model.delivered({id_envio:id(b.id_envio),observacion:optionalText(b.observacion,'Observación',1000),url_evidencia:optionalText(b.url_evidencia,'URL de evidencia',2000),receptor:optionalText(b.receptor,'Receptor',160),actor:req.user.id_usuario}));}

export async function countStock(req,res) {
  const input = req.body || {};
  const cantidad = String(input.cantidad);
  if (!/^\d{1,11}(\.\d{1,3})?$/.test(cantidad)) throw new HttpError(422, 'Ingresa una cantidad de cero o más con hasta tres decimales.');
  ok(res, await model.countStock({
    id_producto: id(input.id_producto),
    id_ubicacion: id(input.id_ubicacion),
    id_lote:optionalId(input.id_lote),caducidad:input.caducidad===true,
    cantidad,
    referencia: text(input.referencia, 'Motivo del conteo', 100),
    actor: req.user.id_usuario,
  }));
}

export async function createStockLocation(req,res) {
  const input = req.body || {};
  ok(res, await model.createStockLocation({
    almacen: text(input.almacen, 'Nombre del almacén', 100),
    direccion: text(input.direccion, 'Dirección', 300),
    codigo: text(input.codigo, 'Código de ubicación', 40),
  }), 201);
}

export async function kardex(req,res){
  const offset=Number(req.query.offset || 0);
  if(!Number.isSafeInteger(offset)||offset<0)throw new HttpError(422,'Página inválida.');
  ok(res,await model.kardex(id(req.params.product),offset));
}

export async function purchaseReceived(req,res) {
 const {items, solicitud, id_proveedor, id_ubicacion, solo_orden} = req.body || {};
 if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(solicitud)) throw new HttpError(422,'Identificador de solicitud inválido.');
 if (!Array.isArray(items) || !items.length || items.length>100) throw new HttpError(422,'Selecciona entre 1 y 100 productos.');
 const seen = new Set();
 const lines = items.map(line => {
  const product = id(line?.id_producto);
  if (seen.has(product)) throw new HttpError(422,'Agrupa las botellas del mismo producto en una línea.');
  seen.add(product);
  if (!/^[1-9]\d{0,10}$/.test(String(line.cantidad))) throw new HttpError(422,'Ingresa un número entero positivo de botellas.');
  if (!/^\d{1,14}(\.\d{1,2})?$/.test(String(line.costo))) throw new HttpError(422,'Ingresa el costo unitario en USD con hasta dos decimales.');
  const unidadesPorCompra = line.unidades_por_compra ?? 1;
  if (!Number.isInteger(unidadesPorCompra) || unidadesPorCompra < 1 || unidadesPorCompra > 10000)
   throw new HttpError(422,'Indica cuántas unidades contiene cada paquete.');
  const cantidad = Number(line.cantidad) * unidadesPorCompra;
  if (cantidad > 99999999999) throw new HttpError(422,'La cantidad total supera el máximo permitido.');
  return {id_producto:product,id_lote:optionalId(line.id_lote),lote:lotInput(line.lote),cantidad,costo:line.costo, unidadesPorCompra, id_empaque:optionalId(line.id_empaque)};
 }).sort((a,b)=>BigInt(a.id_producto)<BigInt(b.id_producto)?-1:1);
 ok(res,await model.purchaseReceived({id_proveedor:id(id_proveedor),id_ubicacion:solo_orden===true ? null : id(id_ubicacion),solicitud,items:lines,actor:req.user.id_usuario}),201);
}

export async function setRotation(req,res) {
 const {rotacion} = req.body || {};
 if (!['FIFO','FEFO'].includes(rotacion)) throw new HttpError(422,'Elige primero en entrar o primero en vencer.');
 ok(res,await model.setRotation(id(req.params.product),rotacion));
}
