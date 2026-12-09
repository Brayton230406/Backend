import { pool, transaction } from '../config/db.js';
import { lockCustomer, checkSnapshot } from './cart.repository.js';
import { HttpError } from '../lib/http.js';
import { invoiceInTransaction, paymentInTransaction, DELIVERY_FEE_CENTS } from './operations.repository.js';
import { reserveLine, idempotent, audit } from './inventory.core.js';
import { assertTransition } from './workflow.rules.js';

export async function branches() {
  return (await pool.query('SELECT id_almacen,nombre,direccion FROM almacen ORDER BY nombre')).rows;
}
export async function create(customer, input) {
  return transaction(db => idempotent(db, input.clave, 'pedido', input.actor, () => createInTransaction(db, customer, input)));
}
async function createInTransaction(db, customer, input) {
  {
    // Serializa checkout y sincronización del carrito del mismo cliente.
    await lockCustomer(db, customer);
    if (input.desde_carrito) await checkSnapshot(db, customer, input.items);
    const {rows:states}=await db.query("SELECT id_estado_pedido FROM estado_pedido WHERE nombre='Pendiente' AND NOT es_anulado");
    if (!states.length) throw new HttpError(409,'Falta configurar el estado de pedido Pendiente. Ejecuta db:init o créalo en administración.');
    let address = null;
    if (input.modalidad_entrega==='delivery') {
      const {rows:[row]}=await db.query('INSERT INTO direccion(id_cliente,direccion,ciudad) VALUES($1,$2,$3) RETURNING id_direccion',[customer,input.direccion,input.ciudad]);
      address=row.id_direccion;
    }
    const {rows:[order]}=await db.query('INSERT INTO pedido(id_cliente,id_direccion,id_estado_pedido,modalidad_entrega,observacion) VALUES($1,$2,$3,$4,$5) RETURNING *',[customer,address,states[0].id_estado_pedido,input.modalidad_entrega,input.observacion || null]);
    for (const item of input.items) {
      const {rows:[product]}=await db.query('SELECT * FROM producto p WHERE id_producto=$1 AND michoks_ext.visible_en_tienda(p.id_producto) FOR UPDATE',[item.id_producto]);
      if (!product) throw new HttpError(422,'Uno de los productos ya no está disponible en la tienda.');
      const {rows:[line]}=await db.query('INSERT INTO detalle_pedido(id_pedido,id_producto,cantidad,precio_unitario) VALUES($1,$2,$3,$4) RETURNING id_detalle_pedido',[order.id_pedido,item.id_producto,item.cantidad,product.precio_base]);
      // Reserva por lote según FEFO/FIFO; los compuestos que se arman al vender reservan sus componentes.
      await reserveLine(db,item.id_producto,item.cantidad,line.id_detalle_pedido);
    }
    if(input.billing){
      let destination='A domicilio';
      if(input.branch){
        const {rows:[branch]}=await db.query('SELECT nombre,direccion FROM almacen WHERE id_almacen=$1',[input.branch]);
        if(!branch) throw new HttpError(422,'Sucursal inexistente.');
        destination='Retiro en '+branch.nombre+' · '+branch.direccion;
      }
      const {name,address,email,document}=input.billing;
      const {rows:[billing]}=await db.query(`INSERT INTO datos_facturacion(id_cliente,tipo_identificacion,identificacion,razon_social,direccion_fiscal,email)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id_cliente,tipo_identificacion,identificacion) DO UPDATE SET razon_social=EXCLUDED.razon_social,direccion_fiscal=EXCLUDED.direccion_fiscal,email=EXCLUDED.email RETURNING id_datos_facturacion`,
        [customer,/^\d{13}$/.test(document)?'RUC':/^\d{10}$/.test(document)?'Cedula':'Documento',document,name,address,email]);
      const {rows:[tax]}=await db.query(`INSERT INTO impuesto(nombre,tasa,vigente_desde) VALUES('IVA tienda 15%',0.15,DATE '2026-01-01')
        ON CONFLICT(nombre,vigente_desde) DO UPDATE SET tasa=EXCLUDED.tasa RETURNING id_impuesto`);
      const bill=await invoiceInTransaction(db,{id_pedido:order.id_pedido,id_datos_facturacion:billing.id_datos_facturacion,numero:'WEB-'+order.id_pedido,impuestos:[tax.id_impuesto]});
      // La factura ya incluye la entrega: su total es exactamente lo que paga el cliente.
      const shipping=input.modalidad_entrega==='delivery'?DELIVERY_FEE_CENTS:0;
      order.total=Number(bill.total);

      await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[order.id_pedido,order.id_estado_pedido,
        destination+' · '+input.method+' · Entrega USD '+(shipping/100).toFixed(2)+' · Total USD '+order.total.toFixed(2)+' · Pago pendiente']);
    }
    await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[order.id_pedido,order.id_estado_pedido,'Pedido registrado desde la tienda']);
    await db.query("UPDATE carrito SET estado='convertido' WHERE id_cliente=$1 AND estado='activo'",[customer]);
    await audit(db,{user:input.actor,action:'crear',entity:'pedido',id:order.id_pedido,detail:{lineas:input.items.length}});
    return order;
  }
}
export async function list(customer) {
  return (await pool.query(`SELECT p.*,s.nombre AS estado,
    EXISTS(SELECT 1 FROM pago WHERE id_pedido=p.id_pedido AND referencia_externa='SIM-'||p.id_pedido) AS pago_simulado,
    EXISTS(SELECT 1 FROM factura WHERE id_pedido=p.id_pedido) AS facturado,
    (SELECT COALESCE(sum(round(d.cantidad*d.precio_unitario,2)),0)::text FROM detalle_pedido d WHERE d.id_pedido=p.id_pedido) AS subtotal
    FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) WHERE p.id_cliente=$1 ORDER BY p.id_pedido DESC`,[customer])).rows;
}
export async function detail(customer,id,admin=false) {
  const {rows:[order]}=await pool.query('SELECT * FROM pedido WHERE id_pedido=$1 AND (id_cliente=$2 OR $3::boolean)',[id,customer,admin]);
  if (!order) throw new HttpError(404,'Pedido no encontrado.');
  order.factura=(await pool.query(`SELECT f.*,e.nombre AS estado,fe.importe AS entrega,
      COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago) JOIN estado_pago ep USING(id_estado_pago)
        WHERE a.id_factura=f.id_factura AND ep.es_confirmado),0)::text AS pagado
    FROM factura f JOIN estado_factura e USING(id_estado_factura) LEFT JOIN michoks_ext.factura_entrega fe USING(id_factura)
    WHERE f.id_pedido=$1 ORDER BY f.id_factura DESC LIMIT 1`,[id])).rows[0];
  if(order.factura) order.factura.lineas=(await pool.query('SELECT descripcion,cantidad,precio_unitario,total_linea,id_detalle_factura FROM detalle_factura WHERE id_factura=$1 ORDER BY id_detalle_factura',[order.factura.id_factura])).rows;
  order.detalles=(await pool.query('SELECT d.*,p.nombre FROM detalle_pedido d JOIN producto p USING(id_producto) WHERE id_pedido=$1',[id])).rows;
  order.historial=(await pool.query('SELECT h.*,e.nombre AS estado FROM historial_pedido h JOIN estado_pedido e USING(id_estado_pedido) WHERE id_pedido=$1 ORDER BY fecha',[id])).rows;
  return order;
}
export async function cancel(customer,id,actor=null,motivo='Cancelado por el cliente') {
  return transaction(async db => {
    const {rows:[order]}=await db.query('SELECT p.*, e.nombre AS estado, e.es_anulado FROM pedido p JOIN estado_pedido e USING(id_estado_pedido) WHERE p.id_pedido=$1 AND p.id_cliente=$2 FOR UPDATE OF p',[id,customer]);
    if (!order) throw new HttpError(404,'Pedido no encontrado.');
    if (order.es_anulado) return {id_pedido:id};
    await assertTransition(db,'pedido',order.estado,'Anulado',['cliente'],motivo);
    if ((await db.query('SELECT 1 FROM pago WHERE id_pedido=$1 UNION ALL SELECT 1 FROM envio WHERE id_pedido=$1',[id])).rowCount) throw new HttpError(409,'Contacta con la tienda: este pedido ya tiene pagos o envío.');
    return annulOrder(db,{id_pedido:id,actor,motivo,observacion:'Cancelado por el cliente'});
  });
}

/** Anula un pedido sin envío: libera reservas, anula su factura vigente y deja rastro del actor y el motivo. */
export async function annulOrder(db,{id_pedido,actor,motivo,observacion}) {
  const {rows:[state]}=await db.query("SELECT id_estado_pedido FROM estado_pedido WHERE nombre='Anulado' AND es_anulado");
  if (!state) throw new HttpError(409,'Falta configurar el estado Anulado.');
  const {rows:[bill]}=await db.query(`SELECT f.id_factura FROM factura f JOIN estado_factura e USING(id_estado_factura)
    WHERE f.id_pedido=$1 AND NOT e.es_anulado FOR UPDATE OF f`,[id_pedido]);
  if (bill) await creditNoteForInvoice(db,bill.id_factura,motivo);
  await db.query('UPDATE pedido SET id_estado_pedido=$1 WHERE id_pedido=$2',[state.id_estado_pedido,id_pedido]);
  const released=await db.query('UPDATE reserva_inventario SET activa=false WHERE activa AND id_detalle_pedido IN(SELECT id_detalle_pedido FROM detalle_pedido WHERE id_pedido=$1)',[id_pedido]);
  await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[id_pedido,state.id_estado_pedido,(observacion || 'Pedido anulado')+' · Motivo: '+motivo]);
  await audit(db,{user:actor,action:'anular',entity:'pedido',id:id_pedido,reason:motivo,detail:{reservas_liberadas:released.rowCount,factura_anulada:bill?.id_factura || null}});
  return {id_pedido,estado:'Anulado',reservas_liberadas:released.rowCount,factura_anulada:bill?.id_factura || null};
}

/** Emite una nota de crédito por el total y deja la factura en estado Anulada (no se borra). */
export async function creditNoteForInvoice(db,invoiceId,motivo) {
  const {rows:[bill]}=await db.query('SELECT * FROM factura WHERE id_factura=$1',[invoiceId]);
  const {rows:[voided]}=await db.query("INSERT INTO estado_factura(nombre,es_anulado) VALUES('Anulada',true) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *");
  if(!voided.es_anulado) throw new HttpError(409,'El estado Anulada debe estar marcado como anulado.');
  const {rows:[note]}=await db.query('INSERT INTO nota_credito(id_factura,numero,motivo,total) VALUES($1,$2,$3,$4) RETURNING *',[bill.id_factura,'NC-'+bill.numero,motivo,bill.total]);
  await db.query(`INSERT INTO detalle_nota_credito(id_nota_credito,id_detalle_factura,cantidad,importe)
    SELECT $1,id_detalle_factura,cantidad,total_linea FROM detalle_factura WHERE id_factura=$2 AND total_linea>0`,[note.id_nota_credito,bill.id_factura]);
  await db.query('UPDATE factura SET id_estado_factura=$1 WHERE id_factura=$2',[voided.id_estado_factura,bill.id_factura]);
  return note;
}

/**
 * Repara una sola vez los pagos simulados antiguos: antes quedaban como 'Simulado' (no confirmado) y sin
 * aplicarse a la factura, así que el pedido decía Pagado y la factura $0,00. Ahora se confirman, se aplican
 * hasta el saldo de la factura vigente y, si el pedido seguía Pendiente, pasa a Pagado. Idempotente.
 */
export async function settleSimulatedPayments(db) {
  const {rows:[confirmed]}=await db.query("INSERT INTO estado_pago(nombre,es_confirmado) VALUES('Confirmado',true) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pago,es_confirmado");
  if(!confirmed.es_confirmado) return 0;
  const {rows}=await db.query(`SELECT g.id_pago,g.id_pedido,g.importe,f.id_factura,
      f.total-COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago x USING(id_pago) JOIN estado_pago y USING(id_estado_pago)
        WHERE a.id_factura=f.id_factura AND y.es_confirmado),0) AS saldo
    FROM pago g JOIN estado_pago e USING(id_estado_pago)
    JOIN factura f ON f.id_pedido=g.id_pedido JOIN estado_factura ef ON ef.id_estado_factura=f.id_estado_factura AND NOT ef.es_anulado
    WHERE NOT e.es_confirmado AND g.referencia_externa='SIM-'||g.id_pedido
      AND NOT EXISTS (SELECT 1 FROM aplicacion_pago_factura a WHERE a.id_pago=g.id_pago)
    FOR UPDATE OF g`);
  for(const row of rows){
    await db.query('UPDATE pago SET id_estado_pago=$1 WHERE id_pago=$2',[confirmed.id_estado_pago,row.id_pago]);
    const applied=Math.min(Number(row.importe),Number(row.saldo));
    if(applied>0) await db.query('INSERT INTO aplicacion_pago_factura(id_pago,id_factura,importe_aplicado) VALUES($1,$2,$3)',[row.id_pago,row.id_factura,applied.toFixed(2)]);
  }
  const {rows:[paid]}=await db.query(`INSERT INTO estado_pedido(nombre) VALUES('Pagado')
    ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pedido`);
  await db.query(`WITH updated AS (
    UPDATE pedido p SET id_estado_pedido=$1 FROM estado_pedido previous
    WHERE previous.id_estado_pedido=p.id_estado_pedido AND previous.nombre='Pendiente'
      AND p.id_pedido=ANY($2::bigint[])
    RETURNING p.id_pedido
  ) INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion)
    SELECT id_pedido,$1,'Pago simulado registrado' FROM updated`,[paid.id_estado_pedido,rows.map(r=>r.id_pedido)]);
  return rows.length;
}

/**
 * Pago con tarjeta simulado desde la tienda: se registra como pago confirmado y se aplica a la factura
 * con la misma regla que el pago de administración, así el pedido pasa a Pagado y la factura queda saldada.
 */
export function simulatePayment(customer,id,actor=null){
  return transaction(async db=>{
    const {rows:[order]}=await db.query(`SELECT p.modalidad_entrega,s.es_anulado FROM pedido p JOIN estado_pedido s USING(id_estado_pedido)
      WHERE p.id_cliente=$1 AND p.id_pedido=$2 FOR UPDATE OF p`,[customer,id]);
    if(!order) throw new HttpError(404,'Pedido no encontrado.');
    if(order.es_anulado) throw new HttpError(409,'El pedido está anulado.');
    const reference='SIM-'+id;
    const existing=await db.query('SELECT * FROM pago WHERE referencia_externa=$1 AND id_pedido=$2',[reference,id]);
    if(existing.rowCount) return existing.rows[0];
    const {rows:[bill]}=await db.query(`SELECT f.id_factura,f.total-COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago)
        JOIN estado_pago ep USING(id_estado_pago) WHERE a.id_factura=f.id_factura AND ep.es_confirmado),0) AS saldo
      FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE f.id_pedido=$1 AND NOT e.es_anulado`,[id]);
    if(!bill) throw new HttpError(409,'El pedido necesita una factura vigente.');
    if(Number(bill.saldo)<=0) throw new HttpError(409,'El pedido ya tiene un pago registrado.');
    const {rows:[method]}=await db.query("INSERT INTO metodo_pago(nombre) VALUES('Simulación') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_metodo_pago");
    return paymentInTransaction(db,{id_factura:bill.id_factura,id_metodo_pago:method.id_metodo_pago,importe:bill.saldo,referencia:reference,actor});
  });
}
