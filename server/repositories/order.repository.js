import { pool, transaction } from '../config/db.js';
import { lockCustomer, checkSnapshot } from './cart.repository.js';
import { HttpError } from '../lib/http.js';
import { invoiceInTransaction } from './operations.repository.js';

export async function branches() {
  return (await pool.query('SELECT id_almacen,nombre,direccion FROM almacen ORDER BY nombre')).rows;
}
export async function create(customer, input) {
  return transaction(async db => {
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
      const {rows:[product]}=await db.query('SELECT * FROM producto WHERE id_producto=$1 AND activo FOR UPDATE',[item.id_producto]);
      if (!product) throw new HttpError(422,'Producto inexistente o inactivo.');
      const {rows:[line]}=await db.query('INSERT INTO detalle_pedido(id_pedido,id_producto,cantidad,precio_unitario) VALUES($1,$2,$3,$4) RETURNING id_detalle_pedido',[order.id_pedido,item.id_producto,item.cantidad,product.precio_base]);
      // Bloqueo de existencias evita sobreventa entre clientes concurrentes.
      const {rows:stock}=await db.query(`SELECT e.* FROM existencia e JOIN producto_almacen pa USING(id_producto_almacen) LEFT JOIN lote l USING(id_lote)
        WHERE pa.id_producto=$1 AND (l.fecha_caducidad IS NULL OR l.fecha_caducidad>=CURRENT_DATE) ORDER BY CASE WHEN NOT EXISTS (SELECT 1 FROM michoks_archivo.producto_configuracion c WHERE c.id_producto=pa.id_producto AND c.rotacion='FIFO') THEN l.fecha_caducidad END NULLS LAST,
        (SELECT min(m.fecha) FROM movimiento_inventario m JOIN tipo_movimiento t USING(id_tipo_movimiento)
          WHERE m.id_existencia=e.id_existencia AND t.signo=1) NULLS LAST,e.id_existencia FOR UPDATE OF e`,[item.id_producto]);
      let pending=String(item.cantidad);
      for (const entry of stock) {
        const {rows:[allocation]}=await db.query(`SELECT LEAST($1::numeric,GREATEST($2::numeric-COALESCE(sum(cantidad),0),0)) AS take
          FROM reserva_inventario WHERE id_existencia=$3 AND activa AND (vence_en IS NULL OR vence_en>now())`,[pending,entry.cantidad,entry.id_existencia]);
        if(Number(allocation.take)>0) {
          await db.query('INSERT INTO reserva_inventario(id_existencia,id_detalle_pedido,cantidad) VALUES($1,$2,$3)',[entry.id_existencia,line.id_detalle_pedido,allocation.take]);
          pending=(await db.query('SELECT $1::numeric-$2::numeric AS remaining',[pending,allocation.take])).rows[0].remaining;
        }
        if(Number(pending)===0)break;
      }
      if (pending>0) throw new HttpError(409,`Stock insuficiente para ${product.nombre}.`);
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
      const shipping=input.modalidad_entrega==='delivery'?300:0;
      order.total=(Math.round(Number(bill.total)*100)+shipping)/100;

      await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[order.id_pedido,order.id_estado_pedido,
        destination+' · '+input.method+' · Entrega USD '+(shipping/100).toFixed(2)+' · Total USD '+order.total.toFixed(2)+' · Pago pendiente']);
    }
    await db.query('INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,$3)',[order.id_pedido,order.id_estado_pedido,'Pedido registrado desde la tienda']);
    await db.query("UPDATE carrito SET estado='convertido' WHERE id_cliente=$1 AND estado='activo'",[customer]);
    return order;
  });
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
  order.factura=(await pool.query(`SELECT f.*,e.nombre AS estado FROM factura f JOIN estado_factura e USING(id_estado_factura)
    WHERE f.id_pedido=$1 ORDER BY f.id_factura DESC LIMIT 1`,[id])).rows[0];
  if(order.factura) order.factura.lineas=(await pool.query('SELECT descripcion,cantidad,precio_unitario,total_linea,id_detalle_factura FROM detalle_factura WHERE id_factura=$1 ORDER BY id_detalle_factura',[order.factura.id_factura])).rows;
  order.detalles=(await pool.query('SELECT d.*,p.nombre FROM detalle_pedido d JOIN producto p USING(id_producto) WHERE id_pedido=$1',[id])).rows;
  order.historial=(await pool.query('SELECT h.*,e.nombre AS estado FROM historial_pedido h JOIN estado_pedido e USING(id_estado_pedido) WHERE id_pedido=$1 ORDER BY fecha',[id])).rows;
  return order;
}
export async function cancel(customer,id) {
  return transaction(async db => {
    const {rows:[order]}=await db.query('SELECT p.*, e.nombre AS estado, e.es_anulado FROM pedido p JOIN estado_pedido e USING(id_estado_pedido) WHERE p.id_pedido=$1 AND p.id_cliente=$2 FOR UPDATE OF p',[id,customer]);
    if (!order) throw new HttpError(404,'Pedido no encontrado.');
    if (order.es_anulado) return {id_pedido:id};
    if (order.estado !== 'Pendiente') throw new HttpError(409,'Solo se pueden cancelar pedidos pendientes.');
    if ((await db.query('SELECT 1 FROM pago WHERE id_pedido=$1 UNION ALL SELECT 1 FROM factura WHERE id_pedido=$1 UNION ALL SELECT 1 FROM envio WHERE id_pedido=$1',[id])).rowCount) throw new HttpError(409,'Contacta con la tienda: este pedido ya tiene pagos, factura o envío.');
    const {rows:[state]}=await db.query("SELECT id_estado_pedido FROM estado_pedido WHERE nombre='Anulado' AND es_anulado");
    if (!state) throw new HttpError(409,'Falta configurar el estado Anulado.');
    await db.query('UPDATE pedido SET id_estado_pedido=$1 WHERE id_pedido=$2',[state.id_estado_pedido,id]);
    await db.query('UPDATE reserva_inventario SET activa=false WHERE id_detalle_pedido IN(SELECT id_detalle_pedido FROM detalle_pedido WHERE id_pedido=$1)',[id]);
    await db.query("INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion) VALUES($1,$2,'Cancelado por el cliente')",[id,state.id_estado_pedido]);
    return {id_pedido:id};
  });
}

export async function updatePaidOrders(db, orderId = null) {
  const {rows:[paid]} = await db.query(`INSERT INTO estado_pedido(nombre) VALUES('Pagado')
    ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pedido`);
  await db.query(`WITH updated AS (
    UPDATE pedido p SET id_estado_pedido=$1 FROM estado_pedido previous
    WHERE previous.id_estado_pedido=p.id_estado_pedido AND previous.nombre='Pendiente'
      AND ($2::bigint IS NULL OR p.id_pedido=$2)
      AND EXISTS (SELECT 1 FROM pago g JOIN estado_pago e USING(id_estado_pago)
        WHERE g.id_pedido=p.id_pedido AND e.nombre='Simulado' AND g.referencia_externa='SIM-'||p.id_pedido)
    RETURNING p.id_pedido
  ) INSERT INTO historial_pedido(id_pedido,id_estado_pedido,observacion)
    SELECT id_pedido,$1,'Pago simulado registrado' FROM updated`,[paid.id_estado_pedido, orderId]);
}

export function simulatePayment(customer,id){
  return transaction(async db=>{
    const {rows:[order]}=await db.query(`SELECT p.modalidad_entrega,s.es_anulado FROM pedido p JOIN estado_pedido s USING(id_estado_pedido)
      WHERE p.id_cliente=$1 AND p.id_pedido=$2 FOR UPDATE OF p`,[customer,id]);
    if(!order) throw new HttpError(404,'Pedido no encontrado.');
    if(order.es_anulado) throw new HttpError(409,'El pedido está anulado.');
    const reference='SIM-'+id;
    const existing=await db.query('SELECT * FROM pago WHERE referencia_externa=$1 AND id_pedido=$2',[reference,id]);
    if(existing.rowCount) return existing.rows[0];
    const {rows:[bill]}=await db.query('SELECT f.total FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE id_pedido=$1 AND NOT e.es_anulado',[id]);
    if(!bill) throw new HttpError(409,'El pedido necesita una factura vigente.');
    if((await db.query('SELECT 1 FROM pago WHERE id_pedido=$1',[id])).rowCount) throw new HttpError(409,'El pedido ya tiene un pago registrado.');
    const {rows:[method]}=await db.query("INSERT INTO metodo_pago(nombre) VALUES('Simulación') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_metodo_pago");
    const {rows:[state]}=await db.query("INSERT INTO estado_pago(nombre,es_confirmado) VALUES('Simulado',false) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_estado_pago");
    const payment = (await db.query(`INSERT INTO pago(id_pedido,id_metodo_pago,id_estado_pago,importe,referencia_externa) VALUES($1,$2,$3,$4::numeric+$5::numeric,$6) RETURNING *`,
      [id,method.id_metodo_pago,state.id_estado_pago,bill.total,order.modalidad_entrega==='delivery'?3:0,reference])).rows[0];
    await updatePaidOrders(db,id);
    return payment;
  });
}
