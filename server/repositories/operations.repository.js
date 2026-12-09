import { pool, transaction, businessToday } from '../config/db.js';
import { HttpError } from '../lib/http.js';
import { assertTransition } from './workflow.rules.js';
import { recordMovement, ensureStock, upsertLot, expectedReservation, audit, toDate } from './inventory.core.js';
const fail=message=>{throw new HttpError(409,message);};
async function orderLock(db,id){
 const {rows:[order]}=await db.query('SELECT p.*,s.es_anulado FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) WHERE p.id_pedido=$1 FOR UPDATE OF p',[id]);
 if(!order || order.es_anulado)fail('El pedido no existe o está anulado.');
 return order;
}
/** Tarifa única de entrega a domicilio (centavos), la misma que muestra el checkout. */
export const DELIVERY_FEE_CENTS=300;
export async function invoice(input){
 return transaction(db=>invoiceInTransaction(db,input));
}
export async function invoiceInTransaction(db,input){
  const order=await orderLock(db,input.id_pedido);
  if((await db.query('SELECT 1 FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE f.id_pedido=$1 AND NOT e.es_anulado',[input.id_pedido])).rowCount)fail('El pedido ya tiene una factura vigente.');
  if((await db.query('SELECT 1 FROM pedido_cupon WHERE id_pedido=$1',[input.id_pedido])).rowCount)fail('Este pedido tiene descuentos: completa su facturación con el desglose correspondiente en administración.');
  const {rows:[billing]}=await db.query('SELECT * FROM datos_facturacion WHERE id_datos_facturacion=$1 AND id_cliente=$2',[input.id_datos_facturacion,order.id_cliente]);
  if(!billing)fail('Los datos de facturación no pertenecen al cliente del pedido.');
  const {rows:taxes}=await db.query('SELECT * FROM impuesto WHERE id_impuesto=ANY($1::bigint[]) AND vigente_desde<=CURRENT_DATE AND (vigente_hasta IS NULL OR vigente_hasta>=CURRENT_DATE) ORDER BY id_impuesto',[input.impuestos]);
  if(taxes.length!==input.impuestos.length)fail('Hay impuestos inexistentes, repetidos o fuera de vigencia.');
  const {rows:lines}=await db.query('SELECT d.*,p.nombre,round(d.cantidad*d.precio_unitario,2) AS base FROM detalle_pedido d JOIN producto p USING(id_producto) WHERE id_pedido=$1 ORDER BY d.id_detalle_pedido',[input.id_pedido]);
  if(!lines.length)fail('El pedido no tiene detalles.');
  const {rows:[state]}=await db.query("INSERT INTO estado_factura(nombre) VALUES('Emitida') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *");
  if(state.es_anulado)fail('El estado Emitida está configurado como anulado.');
  const {rows:[bill]}=await db.query(`INSERT INTO factura(id_pedido,id_datos_facturacion,id_estado_factura,numero,tipo_identificacion_snapshot,identificacion_snapshot,razon_social_snapshot,direccion_fiscal_snapshot,email_snapshot,subtotal,total,moneda)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,$10) RETURNING id_factura`,[order.id_pedido,billing.id_datos_facturacion,state.id_estado_factura,input.numero,billing.tipo_identificacion,billing.identificacion,billing.razon_social,billing.direccion_fiscal,billing.email,order.moneda]);
  for(const line of lines){
   const {rows:[detail]}=await db.query(`INSERT INTO detalle_factura(id_factura,id_detalle_pedido,cantidad,descripcion,precio_unitario,base_imponible,total_linea) VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING id_detalle_factura`,[bill.id_factura,line.id_detalle_pedido,line.cantidad,line.nombre,line.precio_unitario,line.base]);
   for(const tax of taxes)await db.query('INSERT INTO detalle_factura_impuesto(id_detalle_factura,id_impuesto,base_imponible,tasa_aplicada,importe) VALUES($1,$2,$3,$4,round($3::numeric*$4::numeric,2))',[detail.id_detalle_factura,tax.id_impuesto,line.base,tax.tasa]);
   await db.query(`UPDATE detalle_factura d SET impuesto=t.importe,total_linea=d.base_imponible+t.importe FROM (SELECT COALESCE(sum(importe),0) AS importe FROM detalle_factura_impuesto WHERE id_detalle_factura=$1) t WHERE d.id_detalle_factura=$1`,[detail.id_detalle_factura]);
  }
  // La entrega a domicilio va en la misma factura que se cobra: se suma a la base y al total, sin IVA adicional.
  const shipping=order.modalidad_entrega==='delivery'?DELIVERY_FEE_CENTS/100:0;
  if(shipping>0)await db.query('INSERT INTO michoks_ext.factura_entrega(id_factura,importe) VALUES($1,$2)',[bill.id_factura,shipping]);
  const saved=(await db.query(`UPDATE factura f SET subtotal=t.base+$2::numeric,impuesto=t.impuesto,total=t.total+$2::numeric FROM (SELECT sum(base_imponible) AS base,sum(impuesto) AS impuesto,sum(total_linea) AS total FROM detalle_factura WHERE id_factura=$1) t WHERE f.id_factura=$1 RETURNING f.*`,[bill.id_factura,shipping])).rows[0];
  saved.entrega=shipping?shipping.toFixed(2):null;
  return saved;
}
export async function payment(input){
 return transaction(db=>paymentInTransaction(db,input));
}
export async function paymentInTransaction(db,input){
  const {rows:[bill]}=await db.query('SELECT f.*,e.es_anulado FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE id_factura=$1 FOR UPDATE OF f',[input.id_factura]);
  if(!bill || bill.es_anulado)fail('Factura inexistente o anulada.');
  await orderLock(db,bill.id_pedido);
  const {rows:[method]}=await db.query('SELECT 1 FROM metodo_pago WHERE id_metodo_pago=$1 AND activo',[input.id_metodo_pago]);
  if(!method)fail('Método de pago inactivo o inexistente.');
  const {rows:[{available}]}=await db.query(`SELECT $1::numeric<=f.total-COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago p USING(id_pago) JOIN estado_pago e USING(id_estado_pago) WHERE a.id_factura=f.id_factura AND e.es_confirmado),0) AS available FROM factura f WHERE id_factura=$2`,[input.importe,bill.id_factura]);
  if(!available)fail('El importe excede el saldo pendiente de la factura.');
  const {rows:[state]}=await db.query("INSERT INTO estado_pago(nombre,es_confirmado) VALUES('Confirmado',true) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *");
  if(!state.es_confirmado)fail('El estado de pago Confirmado está mal configurado.');
  const {rows:[payment]}=await db.query('INSERT INTO pago(id_pedido,id_metodo_pago,id_estado_pago,importe,moneda,referencia_externa) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[bill.id_pedido,input.id_metodo_pago,state.id_estado_pago,input.importe,bill.moneda,input.referencia]);
  await db.query('INSERT INTO aplicacion_pago_factura(id_pago,id_factura,importe_aplicado) VALUES($1,$2,$3)',[payment.id_pago,bill.id_factura,input.importe]);
  // Al cubrir el total, el pedido pendiente pasa a Pagado y queda en el historial con el responsable.
  const {rows:[settled]}=await db.query(`SELECT f.total<=COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago p USING(id_pago) JOIN estado_pago e USING(id_estado_pago) WHERE a.id_factura=f.id_factura AND e.es_confirmado),0) AS paid FROM factura f WHERE id_factura=$1`,[bill.id_factura]);
  const {rows:[current]}=await db.query('SELECT s.nombre FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) WHERE p.id_pedido=$1',[bill.id_pedido]);
  if(settled.paid && current.nombre==='Pendiente'){
   const {rows:[paid]}=await db.query("INSERT INTO estado_pedido(nombre) VALUES('Pagado') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pedido");
   await db.query('UPDATE pedido SET id_estado_pedido=$1 WHERE id_pedido=$2',[paid.id_estado_pedido,bill.id_pedido]);
   await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[bill.id_pedido,paid.id_estado_pedido,'Pago confirmado · '+(input.referencia || 'sin referencia')]);
  }
  await audit(db,{user:input.actor,action:'registrar_pago',entity:'factura',id:bill.id_factura,detail:{importe:input.importe,id_pago:payment.id_pago}});
  return payment;
}
export async function kardex(product,offset) {
  return (await pool.query(`SELECT m.id_movimiento_inventario,m.fecha,m.referencia,m.cantidad*t.signo AS unidades,
    t.nombre AS movimiento,l.codigo_lote,l.fecha_caducidad,u.codigo AS ubicacion,
    d.costo_unitario, dr.cantidad_recibida*d.costo_unitario AS costo_entrada,
    md.saldo_producto AS saldo, mo.nombre AS motivo, md.observacion, us.nombre AS responsable, md.fecha_efectiva
    FROM movimiento_inventario m JOIN tipo_movimiento t USING(id_tipo_movimiento)
    JOIN existencia e USING(id_existencia) JOIN producto_almacen pa USING(id_producto_almacen)
    JOIN ubicacion u USING(id_ubicacion) LEFT JOIN lote l USING(id_lote)
    LEFT JOIN michoks_ext.movimiento_detalle md USING(id_movimiento_inventario)
    LEFT JOIN michoks_ext.motivo_ajuste mo USING(id_motivo_ajuste) LEFT JOIN usuario us ON us.id_usuario=md.id_usuario
    LEFT JOIN recepcion_compra rc ON m.referencia='Recepción #'||rc.id_recepcion_compra AND t.nombre='Entrada por compra'
    LEFT JOIN detalle_compra d ON d.id_compra=rc.id_compra AND d.id_producto=pa.id_producto
    LEFT JOIN detalle_recepcion dr ON dr.id_recepcion_compra=rc.id_recepcion_compra AND dr.id_detalle_compra=d.id_detalle_compra
    WHERE pa.id_producto=$1 ORDER BY m.fecha DESC,m.id_movimiento_inventario DESC LIMIT 25 OFFSET $2`,[product,offset])).rows;
}
export function receive(input){
 return transaction(db => receiveInTransaction(db, input));
}
async function receiveInTransaction(db,input){
  const {rows:[purchase]}=await db.query('SELECT * FROM compra WHERE id_compra=$1 FOR UPDATE',[input.id_compra]);
  if(!purchase || !['confirmada','parcial'].includes(purchase.estado))fail('La compra debe estar confirmada o parcialmente recibida.');
  const {rows:[location]}=await db.query('SELECT * FROM ubicacion WHERE id_ubicacion=$1',[input.id_ubicacion]);
  if(!location)fail('Ubicación inexistente.');
  const {rows:[receipt]}=await db.query('INSERT INTO recepcion_compra(id_compra,id_almacen,referencia) VALUES($1,$2,$3) RETURNING *',[purchase.id_compra,location.id_almacen,input.referencia]);
  for(const item of input.items){
   const {rows:[line]}=await db.query(`SELECT d.*,p.nombre,michoks_ext.requiere_caducidad(d.id_producto) AS requiere_caducidad,d.cantidad-COALESCE((SELECT sum(r.cantidad_recibida) FROM detalle_recepcion r WHERE r.id_detalle_compra=d.id_detalle_compra),0) AS pendiente FROM detalle_compra d JOIN producto p USING(id_producto) WHERE id_detalle_compra=$1 AND id_compra=$2`,[item.id_detalle_compra,purchase.id_compra]);
   if(!line)fail('Detalle ajeno a la compra.');
   if(Number(item.cantidad)>Number(line.pendiente))fail('La recepción supera la cantidad pendiente.');
   await db.query('SELECT id_producto FROM producto WHERE id_producto=$1 FOR UPDATE',[line.id_producto]);
   let lot=item.id_lote;
   if(!lot && item.lote) lot=(await upsertLot(db,line.id_producto,{...item.lote,id_proveedor:purchase.id_proveedor})).id_lote;
   if(line.requiere_caducidad){
    if(!lot) throw new HttpError(422,`${line.nombre} requiere lote con fecha de caducidad.`);
    const {rows:[l]}=await db.query('SELECT fecha_caducidad FROM lote WHERE id_lote=$1',[lot]);
    if(!l?.fecha_caducidad) throw new HttpError(422,`El lote de ${line.nombre} debe tener fecha de caducidad.`);
   }
   if(lot){
    const {rows:[l]}=await db.query('SELECT fecha_caducidad FROM lote WHERE id_lote=$1 AND id_producto=$2',[lot,line.id_producto]);
    if(!l) fail('El lote debe pertenecer al producto.');
    if(l.fecha_caducidad && toDate(l.fecha_caducidad)<businessToday()) fail('No se puede ingresar un lote ya vencido.');
    await db.query('INSERT INTO michoks_ext.lote_detalle(id_lote,id_proveedor) VALUES($1,$2) ON CONFLICT(id_lote) DO NOTHING',[lot,purchase.id_proveedor]);
   }
   const stock=await ensureStock(db,line.id_producto,location.id_ubicacion,lot);
   await db.query('INSERT INTO detalle_recepcion(id_recepcion_compra,id_detalle_compra,cantidad_recibida) VALUES($1,$2,$3)',[receipt.id_recepcion_compra,line.id_detalle_compra,item.cantidad]);
   await recordMovement(db,{id_existencia:stock.id_existencia,tipo:'Entrada por compra',signo:1,cantidad:item.cantidad,
     referencia:'Recepción #'+receipt.id_recepcion_compra,actor:input.actor,documento_tipo:'recepcion',documento_id:receipt.id_recepcion_compra,
     observacion:'Compra #'+purchase.id_compra+' · costo unitario USD '+line.costo_unitario});
  }
  await db.query(`UPDATE compra SET estado=CASE WHEN EXISTS(SELECT 1 FROM detalle_compra d WHERE id_compra=$1 AND d.cantidad>COALESCE((SELECT sum(r.cantidad_recibida) FROM detalle_recepcion r WHERE r.id_detalle_compra=d.id_detalle_compra),0)) THEN 'parcial' ELSE 'recibida' END WHERE id_compra=$1`,[purchase.id_compra]);
  await audit(db,{user:input.actor,action:'recibir_compra',entity:'compra',id:purchase.id_compra,detail:{recepcion:receipt.id_recepcion_compra}});
  return receipt;
}
export function purchaseReceived(input) {
 return transaction(db => purchaseReceivedInTransaction(db,input));
}
export async function purchaseReceivedInTransaction(db,input) {
  const reference = 'Compra web ' + input.solicitud;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[reference]);
  const previous = await db.query('SELECT * FROM recepcion_compra WHERE referencia=$1',[reference]);
  if (previous.rowCount) return previous.rows[0];
  const previousOrder = await db.query("SELECT a.detalle->>'id_compra' AS id FROM michoks_ext.auditoria a WHERE a.accion='orden_compra' AND a.id_entidad=$1",[input.solicitud]);
  if (previousOrder.rowCount) return (await db.query('SELECT * FROM compra WHERE id_compra=$1',[previousOrder.rows[0].id])).rows[0];
  const supplier = await db.query('SELECT 1 FROM proveedor WHERE id_proveedor=$1 AND activo FOR SHARE',[input.id_proveedor]);
  if (!supplier.rowCount) fail('Selecciona un proveedor activo.');
  const {rows:[purchase]} = await db.query("INSERT INTO compra(id_proveedor,estado) VALUES($1,'confirmada') RETURNING id_compra",[input.id_proveedor]);
  const items = [];
  for (const line of input.items) {
   const product = await db.query('SELECT unidades_pack FROM producto JOIN presentacion USING(id_presentacion) WHERE id_producto=$1 AND activo FOR UPDATE OF producto',[line.id_producto]);
   if (!product.rowCount) fail('Selecciona un producto activo.');
   const factor = line.unidadesPorCompra ?? 1;
   if (factor > 1 && product.rows[0].unidades_pack > 1)
    fail('Para desglosar paquetes, selecciona el producto que se vende por unidad.');
   if (input.id_ubicacion && factor > 1 && !line.id_lote && !line.lote) fail('Selecciona el lote de las unidades recibidas.');
   const {rows:[{unitCost}]} = await db.query('SELECT ($1::numeric/$2)::numeric(16,2) AS "unitCost"',[line.costo,String(factor)]);
   await db.query(`INSERT INTO producto_proveedor(id_proveedor,id_producto,costo) VALUES($1,$2,$3)
    ON CONFLICT(id_proveedor,id_producto) DO UPDATE SET costo=EXCLUDED.costo`,[input.id_proveedor,line.id_producto,unitCost]);
   if (line.id_empaque) {
    // Recuerda el empaque y el último precio pagado para proponerlos en la próxima compra a este proveedor.
    const {rows:[pack]} = await db.query('SELECT unidades FROM michoks_ext.empaque WHERE id_empaque=$1',[line.id_empaque]);
    if (!pack || pack.unidades !== factor) fail('El empaque elegido no coincide con las unidades por paquete.');
    await db.query(`INSERT INTO michoks_ext.producto_proveedor_empaque(id_proveedor,id_producto,id_empaque,costo_empaque) VALUES($1,$2,$3,$4)
     ON CONFLICT(id_proveedor,id_producto) DO UPDATE SET id_empaque=EXCLUDED.id_empaque,costo_empaque=EXCLUDED.costo_empaque,actualizado_en=now()`,
     [input.id_proveedor,line.id_producto,line.id_empaque,line.costo]);
   }
   const {rows:[detail]} = await db.query(`INSERT INTO detalle_compra(id_compra,id_producto,cantidad,costo_unitario)
    VALUES($1,$2,$3,$4) RETURNING id_detalle_compra`,[purchase.id_compra,line.id_producto,line.cantidad,unitCost]);
   items.push({...detail,cantidad:line.cantidad,id_lote:line.id_lote,lote:line.lote});
  }
  if (!input.id_ubicacion) {
   await audit(db,{user:input.actor,action:'orden_compra',entity:'compra',id:input.solicitud,detail:{id_compra:purchase.id_compra}});
   return purchase;
  }
  return receiveInTransaction(db,{...purchase,id_ubicacion:input.id_ubicacion,referencia:reference,items,actor:input.actor});
}
export async function dispatch(input){
 return transaction(db=>dispatchInTransaction(db,input));
}
export async function dispatchInTransaction(db,input){
  const order=await orderLock(db,input.id_pedido);
  const {rows:[current]}=await db.query('SELECT nombre FROM estado_pedido WHERE id_estado_pedido=$1',[order.id_estado_pedido]);
  await assertTransition(db,'pedido',current.nombre,'Despachado',['administrador']);
  if((await db.query('SELECT 1 FROM envio WHERE id_pedido=$1',[order.id_pedido])).rowCount)fail('El pedido ya tiene un envío.');
  if(!(await db.query('SELECT 1 FROM transportista WHERE id_transportista=$1 AND activo',[input.id_transportista])).rowCount)fail('Transportista inexistente o inactivo.');
  let address,tariff;
  if(order.modalidad_entrega==='delivery'){
   address=(await db.query('SELECT * FROM direccion WHERE id_direccion=$1 AND id_cliente=$2',[order.id_direccion,order.id_cliente])).rows[0];
   tariff=(await db.query(`SELECT t.* FROM tarifa_delivery t JOIN zona_delivery z USING(id_zona_delivery) WHERE id_tarifa_delivery=$1 AND z.activo AND t.moneda=$2 AND t.vigente_desde<=now() AND (t.vigente_hasta IS NULL OR t.vigente_hasta>now())`,[input.id_tarifa_delivery,order.moneda])).rows[0];
   if(!address || !tariff || !input.ventana_inicio || !input.ventana_fin)fail('Delivery requiere dirección propia, tarifa vigente y ventana horaria.');
  }
  const {rows:[state]}=await db.query("INSERT INTO estado_envio(nombre) VALUES('Despachado') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *");
  if(state.es_final)fail('El estado Despachado no debe ser final.');
  const {rows:[shipment]}=await db.query('INSERT INTO envio(id_pedido,id_transportista,id_estado_envio,guia,fecha_programada) VALUES($1,$2,$3,$4,$5) RETURNING *',[order.id_pedido,input.id_transportista,state.id_estado_envio,input.guia,input.ventana_inicio || null]);
  await db.query('INSERT INTO historial_envio(id_envio,id_estado_envio,observacion) VALUES($1,$2,$3)',[shipment.id_envio,state.id_estado_envio,'Despacho con salida de inventario']);
  const {rows:lines}=await db.query('SELECT * FROM detalle_pedido WHERE id_pedido=$1 ORDER BY id_producto',[order.id_pedido]);
  if(!lines.length)fail('Pedido sin detalles.');
  for(const line of lines){
   await db.query('SELECT id_producto FROM producto WHERE id_producto=$1 FOR UPDATE',[line.id_producto]);
   const {rows:reservations}=await db.query(`SELECT r.*,pa.id_producto AS id_componente FROM reserva_inventario r JOIN existencia e USING(id_existencia) JOIN producto_almacen pa USING(id_producto_almacen) LEFT JOIN lote l USING(id_lote) WHERE (l.fecha_caducidad IS NULL OR l.fecha_caducidad>=CURRENT_DATE) AND id_detalle_pedido=$1 AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now()) ORDER BY e.id_existencia FOR UPDATE OF e,r`,[line.id_detalle_pedido]);
   const expected=await expectedReservation(db,line.id_producto,line.cantidad);
   const reserved=reservations.reduce((sum,r)=>sum+Math.round(Number(r.cantidad)*1000),0)/1000;
   if(reserved!==expected)fail('Reservas insuficientes para completar el despacho. Revisa si algún lote reservado venció.');
   for(const r of reservations){
    await db.query('UPDATE reserva_inventario SET activa=false WHERE id_reserva_inventario=$1',[r.id_reserva_inventario]);
    await recordMovement(db,{id_existencia:r.id_existencia,tipo:'Salida por venta',signo:-1,cantidad:r.cantidad,referencia:'Pedido #'+order.id_pedido,
      actor:input.actor,documento_tipo:'pedido',documento_id:order.id_pedido,
      observacion:String(r.id_componente)!==String(line.id_producto)?'Componente de producto compuesto vendido en el pedido':null});
   }
  }
  if(tariff){
   const {rows:[delivery]}=await db.query(`INSERT INTO delivery(id_envio,id_direccion,id_zona_delivery,id_tarifa_delivery,direccion_entrega_snapshot,ciudad_snapshot,referencia,ventana_inicio,ventana_fin,costo_acordado) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id_delivery`,[shipment.id_envio,address.id_direccion,tariff.id_zona_delivery,tariff.id_tarifa_delivery,address.direccion,address.ciudad,address.referencia,input.ventana_inicio,input.ventana_fin,tariff.importe]);
   shipment.id_delivery=delivery.id_delivery;
   if(input.id_repartidor || input.id_vehiculo){
    const valid=(await db.query('SELECT 1 FROM repartidor r JOIN vehiculo v ON v.id_transportista=r.id_transportista WHERE r.id_repartidor=$1 AND v.id_vehiculo=$2 AND r.id_transportista=$3 AND r.activo AND v.activo',[input.id_repartidor,input.id_vehiculo,input.id_transportista])).rowCount;
    if(!valid)fail('Repartidor y vehículo deben estar activos y pertenecer al transportista.');
    await db.query('INSERT INTO asignacion_delivery(id_delivery,id_repartidor,id_vehiculo) VALUES($1,$2,$3)',[delivery.id_delivery,input.id_repartidor,input.id_vehiculo]);
   }
  }
  await audit(db,{user:input.actor,action:'despachar',entity:'pedido',id:order.id_pedido});
  const {rows:[orderState]}=await db.query("INSERT INTO estado_pedido(nombre) VALUES('Despachado') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pedido");
  await db.query('UPDATE pedido SET id_estado_pedido=$1 WHERE id_pedido=$2',[orderState.id_estado_pedido,order.id_pedido]);
  await db.query("INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,'Pedido despachado')",[order.id_pedido,orderState.id_estado_pedido]);
  return shipment;
}
export async function delivered(input){
 return transaction(db=>deliveredInTransaction(db,input));
}
export async function deliveredInTransaction(db,input){
  const {rows:[shipment]}=await db.query('SELECT e.*,s.es_final FROM envio e JOIN estado_envio s USING(id_estado_envio) WHERE id_envio=$1 FOR UPDATE OF e',[input.id_envio]);
  if(!shipment || shipment.es_final)fail('Envío inexistente o finalizado.');
  const deliveredOrder=await orderLock(db,shipment.id_pedido);
  const {rows:[current]}=await db.query('SELECT nombre FROM estado_pedido WHERE id_estado_pedido=$1',[deliveredOrder.id_estado_pedido]);
  await assertTransition(db,'pedido',current.nombre,'Entregado',['administrador']);
  const {rows:[state]}=await db.query("INSERT INTO estado_envio(nombre,es_entregado,es_final) VALUES('Entregado',true,true) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *");
  if(!state.es_entregado || !state.es_final)fail('El estado Entregado está mal configurado.');
  await db.query('UPDATE envio SET id_estado_envio=$1 WHERE id_envio=$2',[state.id_estado_envio,shipment.id_envio]);
  await db.query('INSERT INTO historial_envio(id_envio,id_estado_envio,observacion) VALUES($1,$2,$3)',[shipment.id_envio,state.id_estado_envio,input.observacion]);
  const {rows:[delivery]}=await db.query('SELECT id_delivery FROM delivery WHERE id_envio=$1',[shipment.id_envio]);
  if(delivery){
   const {rows:[attempt]}=await db.query("INSERT INTO intento_entrega(id_delivery,id_estado_envio,resultado,observacion) VALUES($1,$2,'entregado',$3) RETURNING id_intento_entrega",[delivery.id_delivery,state.id_estado_envio,input.observacion]);
   if(input.url_evidencia)await db.query("INSERT INTO evidencia_entrega(id_intento_entrega,tipo,url_archivo,receptor) VALUES($1,'otro',$2,$3)",[attempt.id_intento_entrega,input.url_evidencia,input.receptor]);
   await db.query('UPDATE asignacion_delivery SET fecha_fin=now() WHERE id_delivery=$1 AND fecha_fin IS NULL',[delivery.id_delivery]);
  }
  const {rows:[orderState]}=await db.query("INSERT INTO estado_pedido(nombre) VALUES('Entregado') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pedido");
  await db.query('UPDATE pedido SET id_estado_pedido=$1 WHERE id_pedido=$2',[orderState.id_estado_pedido,shipment.id_pedido]);
  await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[shipment.id_pedido,orderState.id_estado_pedido,input.observacion]);
  await audit(db,{user:input.actor,action:'entregar',entity:'pedido',id:shipment.id_pedido});
  return {id_envio:shipment.id_envio,estado:'Entregado'};
}

export function countStock(input) {
  return transaction(db=>recordCount(db,input));
}
export async function recordCount(db,{ id_producto, id_ubicacion, cantidad, referencia, id_lote, caducidad, initial=false, actor, observacion }) {
    const product = await db.query('SELECT 1 FROM producto WHERE id_producto=$1 AND (activo OR $2) FOR UPDATE', [id_producto,initial]);
    if (!product.rowCount) throw new HttpError(404, 'Producto activo no encontrado.');
    const stock=await ensureStock(db,id_producto,id_ubicacion,id_lote);
    if(caducidad && !(await db.query('SELECT 1 FROM lote WHERE id_lote=$1 AND fecha_caducidad<=CURRENT_DATE',[id_lote])).rowCount)
      fail('La baja requiere un lote con fecha de caducidad igual o anterior a hoy.');
    const { rows: [adjustment] } = await db.query(`SELECT ($1::numeric-$2::numeric)::text AS diferencia,
      $1::numeric >= COALESCE(sum(cantidad),0) AS permite_reservas
      FROM reserva_inventario WHERE id_existencia=$3 AND activa AND (vence_en IS NULL OR vence_en>now())`,
    [cantidad, stock.cantidad, stock.id_existencia]);
    if (!adjustment.permite_reservas) fail('La cantidad contada es inferior a las unidades ya reservadas.');
    const difference = Number(adjustment.diferencia);
    if(caducidad && difference>0) fail('La baja solo puede reducir existencias.');
    if (difference) {
      const sign = Math.sign(difference);
      await recordMovement(db,{id_existencia:stock.id_existencia,
        tipo:caducidad ? 'Salida por caducidad' : initial ? 'Stock inicial' : sign > 0 ? 'Ajuste de conteo: entrada' : 'Ajuste de conteo: salida',
        signo:sign,cantidad:Math.abs(difference),referencia,actor,observacion:observacion || referencia,
        motivo:caducidad ? 'CADUCIDAD' : initial ? null : 'CONTEO',documento_tipo:'conteo'});
    }
    return { id_existencia: stock.id_existencia, cantidad };
}

export async function createStockLocation({ almacen, direccion, codigo }) {
  return transaction(async db => {
    await db.query('INSERT INTO almacen(nombre,direccion) VALUES ($1,$2) ON CONFLICT(nombre) DO NOTHING', [almacen, direccion]);
    const { rows: [warehouse] } = await db.query('SELECT id_almacen,direccion FROM almacen WHERE nombre=$1', [almacen]);
    if (warehouse.direccion !== direccion) fail('Ya existe un almacén con ese nombre y otra dirección.');
    const { rows: [location] } = await db.query(`INSERT INTO ubicacion(id_almacen,codigo) VALUES ($1,$2)
      ON CONFLICT(id_almacen,codigo) DO NOTHING RETURNING id_ubicacion`, [warehouse.id_almacen, codigo]);
    if (!location) fail('El almacén ya tiene una ubicación con ese código.');
    return location;
  });
}

export async function setRotation(product,rotacion) {
 const {rows:[row]} = await pool.query(`INSERT INTO michoks_ext.producto_config(id_producto,politica_salida)
   SELECT id_producto,$2 FROM producto WHERE id_producto=$1
   ON CONFLICT(id_producto) DO UPDATE SET politica_salida=EXCLUDED.politica_salida,actualizado_en=now()
   RETURNING politica_salida AS rotacion`,[product,rotacion]);
 if (!row) throw new HttpError(404,'Producto inexistente.');
 return row;
}
