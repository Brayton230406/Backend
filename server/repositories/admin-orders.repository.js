// Pedidos y facturas para administración: estados, acciones aplicables y transiciones trazables.
import { pool, transaction } from '../config/db.js';
import { HttpError } from '../lib/http.js';
import { allowedActions, assertTransition } from './workflow.rules.js';
import { idempotent, audit, conflict } from './inventory.core.js';
import { paymentInTransaction, dispatchInTransaction, deliveredInTransaction } from './operations.repository.js';
import { annulOrder, creditNoteForInvoice } from './order.repository.js';

const ADMIN = ['administrador'];

const orderSummary = `SELECT p.id_pedido::text, p.fecha, p.modalidad_entrega, s.nombre AS estado, s.es_anulado,
  u.nombre AS cliente, u.correo AS cliente_correo,
  (SELECT COALESCE(sum(round(d.cantidad*d.precio_unitario,2)),0)::text FROM detalle_pedido d WHERE d.id_pedido=p.id_pedido) AS subtotal,
  f.id_factura::text, f.numero AS factura, f.total::text AS total_factura, ef.nombre AS estado_factura,
  (SELECT fe.importe::text FROM michoks_ext.factura_entrega fe WHERE fe.id_factura=f.id_factura) AS entrega,
  COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago) JOIN estado_pago ep USING(id_estado_pago)
    WHERE a.id_factura=f.id_factura AND ep.es_confirmado),0)::text AS pagado,
  (SELECT count(*) FROM detalle_pedido d WHERE d.id_pedido=p.id_pedido)::int AS lineas
FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) JOIN cliente c USING(id_cliente) JOIN usuario u ON u.id_usuario=c.id_usuario
LEFT JOIN LATERAL (SELECT x.* FROM factura x JOIN estado_factura y USING(id_estado_factura) WHERE x.id_pedido=p.id_pedido
  ORDER BY y.es_anulado, x.id_factura DESC LIMIT 1) f ON TRUE
LEFT JOIN estado_factura ef ON ef.id_estado_factura=f.id_estado_factura`;

export async function listOrders({ estado, q, limit, offset }) {
  const params = [estado || null, q ? '%' + q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%' : null];
  const where = ` WHERE ($1::text IS NULL OR s.nombre=$1) AND ($2::text IS NULL OR lower(u.nombre||' '||u.correo||' '||p.id_pedido||' '||COALESCE(f.numero,'')) LIKE $2 ESCAPE '\\')`;
  const { rows } = await pool.query(`${orderSummary}${where} ORDER BY p.id_pedido DESC LIMIT $3 OFFSET $4`, [...params, limit, offset]);
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM (${orderSummary}${where}) x`, params);
  for (const row of rows) row.acciones = await allowedActions(pool, 'pedido', row.estado, ADMIN);
  return { rows, total };
}

export async function orderDetail(id) {
  const { rows: [order] } = await pool.query(`${orderSummary} WHERE p.id_pedido=$1`, [id]);
  if (!order) throw new HttpError(404, 'Pedido no encontrado.');
  const [lines, history, audits, shipment] = await Promise.all([
    pool.query(`SELECT d.id_detalle_pedido::text, p.nombre, p.sku, d.cantidad::float8, d.precio_unitario::text,
        COALESCE((SELECT json_agg(json_build_object('producto',cp.nombre,'lote',l.codigo_lote,'caducidad',l.fecha_caducidad,'cantidad',r.cantidad,'activa',r.activa) ORDER BY r.id_reserva_inventario)
          FROM reserva_inventario r JOIN existencia e USING(id_existencia) JOIN producto_almacen q USING(id_producto_almacen)
          JOIN producto cp ON cp.id_producto=q.id_producto LEFT JOIN lote l ON l.id_lote=e.id_lote WHERE r.id_detalle_pedido=d.id_detalle_pedido),'[]') AS reservas
      FROM detalle_pedido d JOIN producto p USING(id_producto) WHERE d.id_pedido=$1 ORDER BY d.id_detalle_pedido`, [id]),
    pool.query(`SELECT h.id_historial_pedido::text, h.fecha, e.nombre AS estado, h.observacion FROM historial_pedido h
      JOIN estado_pedido e USING(id_estado_pedido) WHERE h.id_pedido=$1 ORDER BY h.fecha, h.id_historial_pedido`, [id]),
    pool.query(`SELECT a.fecha, a.accion, a.motivo, u.nombre AS responsable FROM michoks_ext.auditoria a LEFT JOIN usuario u USING(id_usuario)
      WHERE a.entidad='pedido' AND a.id_entidad=$1 ORDER BY a.fecha`, [String(id)]),
    pool.query(`SELECT e.id_envio::text, e.guia, s.nombre AS estado, t.nombre AS transportista FROM envio e
      JOIN estado_envio s USING(id_estado_envio) JOIN transportista t USING(id_transportista) WHERE e.id_pedido=$1`, [id]),
  ]);
  return { ...order, detalles: lines.rows, historial: history.rows, auditoria: audits.rows, envio: shipment.rows[0] || null,
    acciones: await allowedActions(pool, 'pedido', order.estado, ADMIN) };
}

async function namedId(db, table, key, name) {
  const { rows: [row] } = await db.query(`INSERT INTO ${table}(nombre) VALUES($1) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING ${key}`, [name]);
  return row[key];
}

/** Delivery: tarifa elegida o la estándar vigente, y ventana horaria elegida o las próximas 2 horas. */
async function deliveryRoute(db, input) {
  let tariff = input.id_tarifa_delivery;
  if (!tariff) {
    const { rows: [row] } = await db.query(`SELECT t.id_tarifa_delivery FROM tarifa_delivery t JOIN zona_delivery z USING(id_zona_delivery)
      WHERE z.activo AND t.vigente_desde <= now() AND (t.vigente_hasta IS NULL OR t.vigente_hasta > now())
      ORDER BY (z.nombre = 'Cobertura MICHOKS') DESC, t.id_tarifa_delivery LIMIT 1`);
    if (!row) throw new HttpError(422, 'Revisa los campos marcados.', { id_tarifa_delivery: 'No hay una tarifa de entrega vigente.' });
    tariff = row.id_tarifa_delivery;
  }
  const start = input.ventana_inicio ? Date.parse(input.ventana_inicio) : Date.now();
  const end = input.ventana_fin ? Date.parse(input.ventana_fin) : start + 2 * 3600000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    throw new HttpError(422, 'Revisa los campos marcados.', { ventana_fin: 'La ventana debe terminar después de empezar.' });
  return { id_tarifa_delivery: tariff, ventana_inicio: new Date(start).toISOString(), ventana_fin: new Date(end).toISOString() };
}

/** Ejecuta una transición validada en el servidor; reintentar con la misma clave devuelve el mismo resultado. */
export async function transitionOrder(id, input, actor) {
  return transaction(db => idempotent(db, input.clave, 'pedido:' + input.destino, actor, async () => {
    const { rows: [order] } = await db.query(`SELECT p.*, s.nombre AS estado FROM pedido p JOIN estado_pedido s USING(id_estado_pedido)
      WHERE p.id_pedido=$1 FOR UPDATE OF p`, [id]);
    if (!order) throw new HttpError(404, 'Pedido no encontrado.');
    await assertTransition(db, 'pedido', order.estado, input.destino, ADMIN, input.motivo);
    if (input.destino === 'Pagado') {
      const { rows: [bill] } = await db.query(`SELECT f.id_factura, f.total - COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago)
          JOIN estado_pago e USING(id_estado_pago) WHERE a.id_factura=f.id_factura AND e.es_confirmado),0) AS saldo
        FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE f.id_pedido=$1 AND NOT e.es_anulado`, [id]);
      if (!bill) conflict('Emite la factura antes de registrar el pago.');
      if (Number(bill.saldo) <= 0) conflict('La factura ya está pagada.');
      const method = input.id_metodo_pago || await namedId(db, 'metodo_pago', 'id_metodo_pago', 'Efectivo');
      await paymentInTransaction(db, { id_factura: bill.id_factura, id_metodo_pago: method, importe: bill.saldo, referencia: input.referencia || null, actor });
    } else if (input.destino === 'Despachado') {
      let carrier = input.id_transportista;
      if (!carrier) {
        if (order.modalidad_entrega === 'delivery') throw new HttpError(422, 'Revisa los campos marcados.', { id_transportista: 'Elige el transportista del delivery.' });
        carrier = await namedId(db, 'transportista', 'id_transportista', 'Retiro en tienda MICHOKS');
      }
      const route = order.modalidad_entrega === 'delivery' ? await deliveryRoute(db, input) : {};
      await dispatchInTransaction(db, { id_pedido: id, id_transportista: carrier, guia: input.guia || null, ...route, actor });
    } else if (input.destino === 'Entregado') {
      const { rows: [shipment] } = await db.query('SELECT id_envio FROM envio WHERE id_pedido=$1', [id]);
      if (!shipment) conflict('El pedido no tiene envío registrado.');
      await deliveredInTransaction(db, { id_envio: shipment.id_envio, observacion: input.motivo || 'Entrega confirmada', receptor: input.receptor || null, actor });
    } else if (input.destino === 'Anulado') {
      if ((await db.query('SELECT 1 FROM envio WHERE id_pedido=$1', [id])).rowCount) conflict('El pedido ya salió de bodega: registra la devolución antes de anularlo.');
      const { rows: payments } = await db.query(`SELECT g.id_pago, g.importe FROM pago g JOIN estado_pago e USING(id_estado_pago) WHERE g.id_pedido=$1 AND e.es_confirmado`, [id]);
      for (const p of payments) await db.query('INSERT INTO reembolso(id_pago,importe,motivo) VALUES($1,$2,$3)', [p.id_pago, p.importe, input.motivo]);
      await annulOrder(db, { id_pedido: id, actor, motivo: input.motivo, observacion: 'Anulado por administración' + (payments.length ? ' · reembolso registrado' : '') });
    }
    await audit(db, { user: actor, action: 'transicion:' + input.destino, entity: 'pedido', id, reason: input.motivo || null, detail: { desde: order.estado } });
    const { rows: [after] } = await db.query('SELECT s.nombre FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) WHERE p.id_pedido=$1', [id]);
    return { id_pedido: String(id), estado_anterior: order.estado, estado: after.nombre };
  }));
}

export async function listInvoices({ estado, q, limit, offset }) {
  const params = [estado || null, q ? '%' + q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%' : null];
  const base = `SELECT f.id_factura::text, f.numero, f.fecha_emision, f.id_pedido::text, e.nombre AS estado, e.es_anulado,
      f.razon_social_snapshot AS cliente, f.identificacion_snapshot AS identificacion, f.subtotal::text, f.impuesto::text, f.total::text,
      (SELECT fe.importe::text FROM michoks_ext.factura_entrega fe WHERE fe.id_factura=f.id_factura) AS entrega,
      COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago) JOIN estado_pago ep USING(id_estado_pago)
        WHERE a.id_factura=f.id_factura AND ep.es_confirmado),0)::text AS pagado,
      (SELECT n.numero FROM nota_credito n WHERE n.id_factura=f.id_factura AND NOT n.anulada LIMIT 1) AS nota_credito,
      sp.nombre AS estado_pedido
    FROM factura f JOIN estado_factura e USING(id_estado_factura) JOIN pedido p USING(id_pedido) JOIN estado_pedido sp ON sp.id_estado_pedido=p.id_estado_pedido
    WHERE ($1::text IS NULL OR e.nombre=$1) AND ($2::text IS NULL OR lower(f.numero||' '||f.razon_social_snapshot||' '||f.identificacion_snapshot) LIKE $2 ESCAPE '\\')`;
  const { rows } = await pool.query(`${base} ORDER BY f.id_factura DESC LIMIT $3 OFFSET $4`, [...params, limit, offset]);
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM (${base}) x`, params);
  for (const row of rows) {
    row.acciones = (await allowedActions(pool, 'factura', row.estado, ADMIN))
      .filter(() => !['Despachado', 'Entregado'].includes(row.estado_pedido));
  }
  return { rows, total };
}

/** Anula una factura emitida con nota de crédito. El pedido conserva su estado y puede refacturarse. */
export async function annulInvoice(id, input, actor) {
  return transaction(db => idempotent(db, input.clave, 'factura:anular', actor, async () => {
    const { rows: [bill] } = await db.query(`SELECT f.*, e.nombre AS estado, sp.nombre AS estado_pedido FROM factura f
      JOIN estado_factura e USING(id_estado_factura) JOIN pedido p USING(id_pedido) JOIN estado_pedido sp ON sp.id_estado_pedido=p.id_estado_pedido
      WHERE f.id_factura=$1 FOR UPDATE OF f`, [id]);
    if (!bill) throw new HttpError(404, 'Factura no encontrada.');
    await assertTransition(db, 'factura', bill.estado, 'Anulada', ADMIN, input.motivo);
    if (['Despachado', 'Entregado'].includes(bill.estado_pedido)) conflict('El pedido ya salió de bodega: registra la devolución antes de anular la factura.');
    const note = await creditNoteForInvoice(db, id, input.motivo);
    await audit(db, { user: actor, action: 'anular', entity: 'factura', id, reason: input.motivo, detail: { nota_credito: note.numero, pedido: bill.id_pedido } });
    await audit(db, { user: actor, action: 'factura_anulada', entity: 'pedido', id: bill.id_pedido, reason: input.motivo, detail: { factura: bill.numero } });
    return { id_factura: String(id), estado: 'Anulada', nota_credito: note.numero };
  }));
}
