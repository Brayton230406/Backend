// Inventario operativo: Kardex filtrable, ajustes con motivo, correcciones compensatorias y armado de cajas.
import { pool, transaction, businessToday } from '../config/db.js';
import { HttpError } from '../lib/http.js';
import { recordMovement, plan, ensureStock, upsertLot, idempotent, audit, conflict, toDate } from './inventory.core.js';

const today = () => businessToday();

export async function kardex({ producto, lote, desde, hasta, tipo, motivo, limit, offset }) {
  const params = [producto || null, lote || null, desde || null, hasta || null, tipo || null, motivo || null];
  const base = `WITH mov AS (
    SELECT m.id_movimiento_inventario::text AS id, m.fecha, m.referencia, m.cantidad::float8 AS cantidad, t.signo,
      (m.cantidad*t.signo)::float8 AS unidades, t.nombre AS movimiento, pa.id_producto::text, p.nombre AS producto, p.sku,
      e.id_lote::text, l.codigo_lote, l.fecha_caducidad::text, ld.fecha_ingreso::text AS fecha_ingreso_lote,
      a.nombre AS almacen, u.codigo AS ubicacion,
      cc.costo_unitario AS costo_compra,
      md.observacion, COALESCE(md.fecha_efectiva, m.fecha::date)::text AS fecha_efectiva, md.documento_tipo, md.documento_id::text,
      md.id_movimiento_corregido::text, mo.nombre AS motivo, mo.codigo AS motivo_codigo, us.nombre AS responsable,
      COALESCE(md.saldo_producto, sum(m.cantidad*t.signo) OVER (PARTITION BY pa.id_producto ORDER BY m.fecha, m.id_movimiento_inventario))::float8 AS saldo,
      sum(m.cantidad*t.signo) OVER (PARTITION BY pa.id_producto, e.id_lote ORDER BY m.fecha, m.id_movimiento_inventario)::float8 AS saldo_lote,
      (SELECT string_agg(c.id_movimiento_inventario::text, ',') FROM michoks_ext.movimiento_detalle c WHERE c.id_movimiento_corregido=m.id_movimiento_inventario) AS corregido_por
    FROM movimiento_inventario m JOIN tipo_movimiento t USING(id_tipo_movimiento)
    JOIN existencia e USING(id_existencia) JOIN producto_almacen pa USING(id_producto_almacen) JOIN producto p ON p.id_producto=pa.id_producto
    JOIN ubicacion u ON u.id_ubicacion=e.id_ubicacion JOIN almacen a ON a.id_almacen=u.id_almacen
    LEFT JOIN lote l ON l.id_lote=e.id_lote LEFT JOIN michoks_ext.lote_detalle ld ON ld.id_lote=e.id_lote
    LEFT JOIN michoks_ext.movimiento_detalle md ON md.id_movimiento_inventario=m.id_movimiento_inventario
    LEFT JOIN michoks_ext.motivo_ajuste mo ON mo.id_motivo_ajuste=md.id_motivo_ajuste
    LEFT JOIN usuario us ON us.id_usuario=md.id_usuario
    -- Costo de la entrada por compra: línea de la compra recibida en esa recepción para el mismo producto.
    LEFT JOIN LATERAL (SELECT d.costo_unitario FROM detalle_recepcion dr JOIN detalle_compra d ON d.id_detalle_compra=dr.id_detalle_compra
      WHERE t.nombre='Entrada por compra' AND d.id_producto=pa.id_producto
        AND dr.id_recepcion_compra=COALESCE(CASE WHEN md.documento_tipo='recepcion' THEN md.documento_id END, substring(m.referencia FROM '^Recepción #([0-9]+)$')::bigint)
      ORDER BY (dr.cantidad_recibida=m.cantidad) DESC, dr.id_detalle_recepcion LIMIT 1) cc ON true
    WHERE ($1::bigint IS NULL OR pa.id_producto=$1)
  ) SELECT * FROM mov WHERE ($2::bigint IS NULL OR id_lote=$2::text)
    AND ($3::date IS NULL OR fecha_efectiva::date>=$3) AND ($4::date IS NULL OR fecha_efectiva::date<=$4)
    AND ($5::text IS NULL OR movimiento=$5) AND ($6::text IS NULL OR motivo_codigo=$6)`;
  // El costo se calcula solo para la página pedida: entradas por compra al costo de su línea; el resto al costo
  // del lote (compra promedio o, en cajas armadas, el costo de los componentes consumidos ÷ cajas).
  const { rows } = await pool.query(`SELECT x.*, round(c.costo, 2)::text AS costo_unitario, round(x.cantidad::numeric*c.costo, 2)::text AS costo_total
    FROM (${base} ORDER BY fecha DESC, id::bigint DESC LIMIT $7 OFFSET $8) x
    CROSS JOIN LATERAL (SELECT COALESCE(x.costo_compra, michoks_ext.costo_lote(x.id_lote::bigint)) AS costo) c
    ORDER BY x.fecha DESC, x.id::bigint DESC`, [...params, limit, offset]);
  for (const row of rows) delete row.costo_compra;
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM (${base}) x`, params);
  return { rows, total };
}

export async function movementTypes() {
  return (await pool.query('SELECT nombre, signo FROM tipo_movimiento ORDER BY nombre')).rows;
}

export async function lots(product) {
  return (await pool.query(`SELECT l.id_lote::text, l.codigo_lote, l.fecha_caducidad::text, ld.fecha_ingreso::text,
      (l.fecha_caducidad < CURRENT_DATE) AS vencido, COALESCE(sum(e.cantidad),0)::float8 AS cantidad
    FROM lote l LEFT JOIN michoks_ext.lote_detalle ld USING(id_lote) LEFT JOIN existencia e ON e.id_lote=l.id_lote
    WHERE l.id_producto=$1 GROUP BY l.id_lote, ld.fecha_ingreso ORDER BY l.fecha_caducidad NULLS LAST, ld.fecha_ingreso, l.id_lote`, [product])).rows;
}

/** Reasigna a otros lotes válidos las reservas de una existencia que sale (p. ej., por caducidad). */
async function reassignReservations(db, existence, product) {
  const { rows } = await db.query(`SELECT * FROM reserva_inventario WHERE id_existencia=$1 AND activa
    AND (vence_en IS NULL OR vence_en>now()) ORDER BY id_reserva_inventario FOR UPDATE`, [existence]);
  for (const reservation of rows) {
    await db.query('UPDATE reserva_inventario SET activa=false WHERE id_reserva_inventario=$1', [reservation.id_reserva_inventario]);
    const { slices, pending } = await plan(db, product, reservation.cantidad);
    if (pending > 0) conflict('No hay otro lote válido para cubrir los pedidos reservados sobre este lote. Anula o ajusta esos pedidos primero.');
    for (const slice of slices) await db.query('INSERT INTO reserva_inventario(id_existencia,id_detalle_pedido,cantidad) VALUES($1,$2,$3)',
      [slice.id_existencia, reservation.id_detalle_pedido, slice.cantidad]);
  }
  return rows.length;
}

/**
 * Ajuste con motivo parametrizado. Descuenta o suma en la existencia (producto, lote y ubicación) elegida,
 * actualiza la disponibilidad y crea el movimiento de Kardex en la misma transacción.
 */
export async function adjust(input, actor) {
  return transaction(db => idempotent(db, input.clave, 'ajuste', actor, async () => {
    const { rows: [reason] } = await db.query('SELECT * FROM michoks_ext.motivo_ajuste WHERE id_motivo_ajuste=$1 AND activo', [input.id_motivo_ajuste]);
    if (!reason || ['CORRECCION', 'ARMADO'].includes(reason.codigo)) throw new HttpError(422, 'Revisa los campos marcados.', { id_motivo_ajuste: 'Elige un motivo de ajuste activo.' });
    const sign = reason.signo !== 0 ? reason.signo : input.direccion === 'entrada' ? 1 : input.direccion === 'salida' ? -1 : 0;
    if (!sign) throw new HttpError(422, 'Revisa los campos marcados.', { direccion: 'Indica si el ajuste suma o resta unidades.' });
    const effective = input.fecha_efectiva || today();
    if (effective > today()) throw new HttpError(422, 'Revisa los campos marcados.', { fecha_efectiva: 'La fecha efectiva no puede ser futura.' });

    let existence;
    if (input.id_existencia) {
      existence = (await db.query(`SELECT e.*, pa.id_producto FROM existencia e JOIN producto_almacen pa USING(id_producto_almacen)
        WHERE e.id_existencia=$1 FOR UPDATE OF e`, [input.id_existencia])).rows[0];
      if (!existence) throw new HttpError(404, 'Existencia no encontrada.');
      if (input.id_producto && String(existence.id_producto) !== String(input.id_producto)) conflict('La existencia no pertenece al producto.');
    } else {
      if (sign < 0) throw new HttpError(422, 'Revisa los campos marcados.', { id_existencia: 'Elige el lote y la ubicación de donde salen las unidades.' });
      let lot = input.id_lote;
      if (!lot && input.lote) lot = (await upsertLot(db, input.id_producto, input.lote)).id_lote;
      existence = { ...(await ensureStock(db, input.id_producto, input.id_ubicacion, lot)), id_producto: input.id_producto };
    }
    const { rows: [lot] } = existence.id_lote
      ? await db.query('SELECT l.*, ld.fecha_ingreso FROM lote l LEFT JOIN michoks_ext.lote_detalle ld USING(id_lote) WHERE l.id_lote=$1', [existence.id_lote])
      : { rows: [null] };
    if (reason.requiere_lote_vencido) {
      if (!lot?.fecha_caducidad) conflict('La baja por caducidad requiere un lote con fecha de caducidad.');
      if (toDate(lot.fecha_caducidad) > effective) conflict(`El lote ${lot.codigo_lote} vence el ${toDate(lot.fecha_caducidad)}: todavía no está vencido en la fecha efectiva.`);
    }
    if (lot?.fecha_ingreso && effective < toDate(lot.fecha_ingreso)) throw new HttpError(422, 'Revisa los campos marcados.', { fecha_efectiva: 'La fecha efectiva no puede ser anterior al ingreso del lote.' });

    const quantity = Number(input.cantidad);
    let reassigned = 0;
    if (sign < 0) {
      const { rows: [free] } = await db.query(`SELECT e.cantidad::float8 AS cantidad, COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r
        WHERE r.id_existencia=e.id_existencia AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now())),0)::float8 AS reservado
        FROM existencia e WHERE e.id_existencia=$1`, [existence.id_existencia]);
      if (quantity > free.cantidad) throw new HttpError(422, 'Revisa los campos marcados.', { cantidad: `Solo hay ${free.cantidad} unidades en este lote y ubicación.` });
      if (quantity > free.cantidad - free.reservado) {
        if (reason.codigo !== 'CADUCIDAD') throw new HttpError(422, 'Revisa los campos marcados.', { cantidad: `${free.reservado} unidades están reservadas por pedidos; puedes retirar hasta ${free.cantidad - free.reservado}.` });
        reassigned = await reassignReservations(db, existence.id_existencia, existence.id_producto);
      }
    }
    const { rows: [doc] } = await db.query(`INSERT INTO michoks_ext.documento_inventario(tipo,id_motivo_ajuste,id_usuario,fecha_efectiva,observacion)
      VALUES('ajuste',$1,$2,$3,$4) RETURNING *`, [reason.id_motivo_ajuste, actor, effective, input.observacion]);
    const movement = await recordMovement(db, {
      id_existencia: existence.id_existencia, signo: sign, cantidad: quantity,
      tipo: reason.codigo === 'CADUCIDAD' ? 'Salida por caducidad' : `Ajuste: ${sign > 0 ? 'entrada' : 'salida'}`,
      referencia: `Ajuste #${doc.id_documento} · ${reason.nombre}`, actor, motivo: reason.codigo, observacion: input.observacion,
      fecha_efectiva: effective, documento_tipo: 'ajuste', documento_id: doc.id_documento,
    });
    await audit(db, { user: actor, action: 'ajustar_inventario', entity: 'existencia', id: existence.id_existencia, reason: reason.nombre,
      detail: { movimiento: movement.id_movimiento_inventario, cantidad: quantity * sign, reservas_reasignadas: reassigned } });
    return { id_ajuste: String(doc.id_documento), id_movimiento: String(movement.id_movimiento_inventario), saldo_existencia: Number(movement.saldo_existencia),
      saldo_producto: Number(movement.saldo_producto), reservas_reasignadas: reassigned, fecha_efectiva: effective };
  }));
}

/** Corrige un movimiento con otro de signo contrario; el original se conserva intacto y enlazado. */
export async function correct(movementId, input, actor) {
  return transaction(db => idempotent(db, input.clave, 'correccion', actor, async () => {
    const { rows: [original] } = await db.query(`SELECT m.*, t.signo, t.nombre AS tipo, pa.id_producto FROM movimiento_inventario m
      JOIN tipo_movimiento t USING(id_tipo_movimiento) JOIN existencia e USING(id_existencia) JOIN producto_almacen pa USING(id_producto_almacen)
      WHERE m.id_movimiento_inventario=$1 FOR UPDATE OF m`, [movementId]);
    if (!original) throw new HttpError(404, 'Movimiento no encontrado.');
    const { rows: [done] } = await db.query(`SELECT COALESCE(sum(m.cantidad),0)::float8 AS corregido FROM michoks_ext.movimiento_detalle d
      JOIN movimiento_inventario m USING(id_movimiento_inventario) WHERE d.id_movimiento_corregido=$1`, [movementId]);
    const remaining = Number(original.cantidad) - done.corregido;
    const quantity = input.cantidad == null ? remaining : Number(input.cantidad);
    if (remaining <= 0) conflict('Este movimiento ya fue corregido por completo.');
    if (quantity > remaining) throw new HttpError(422, 'Revisa los campos marcados.', { cantidad: `Puedes corregir hasta ${remaining} unidades.` });
    const sign = -original.signo;
    if (sign < 0) {
      const { rows: [free] } = await db.query(`SELECT e.cantidad - COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r WHERE r.id_existencia=e.id_existencia
        AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now())),0) AS libre FROM existencia e WHERE id_existencia=$1 FOR UPDATE`, [original.id_existencia]);
      if (quantity > Number(free.libre)) conflict(`Solo quedan ${Number(free.libre)} unidades libres en esa existencia para revertir la entrada.`);
    }
    const reason = (await db.query("SELECT * FROM michoks_ext.motivo_ajuste WHERE codigo='CORRECCION'")).rows[0];
    const { rows: [doc] } = await db.query(`INSERT INTO michoks_ext.documento_inventario(tipo,id_motivo_ajuste,id_usuario,observacion)
      VALUES('correccion',$1,$2,$3) RETURNING *`, [reason.id_motivo_ajuste, actor, input.observacion]);
    const movement = await recordMovement(db, {
      id_existencia: original.id_existencia, signo: sign, cantidad: quantity, tipo: `Corrección: ${sign > 0 ? 'entrada' : 'salida'}`,
      referencia: `Corrige movimiento #${movementId} (${original.referencia})`, actor, motivo: 'CORRECCION',
      observacion: `${input.observacion} · Original: ${original.tipo} del ${toDate(original.fecha)}`,
      documento_tipo: 'correccion', documento_id: doc.id_documento, corregido: movementId,
    });
    await audit(db, { user: actor, action: 'corregir_movimiento', entity: 'movimiento_inventario', id: movementId, reason: input.observacion,
      detail: { compensatorio: movement.id_movimiento_inventario, cantidad: quantity } });
    return { id_movimiento: String(movement.id_movimiento_inventario), corrige: String(movementId), saldo_producto: Number(movement.saldo_producto) };
  }));
}

/**
 * Arma cajas de un compuesto con stock propio: salida de cada componente (según su política)
 * e ingreso de la caja como producto terminado. Al venderla no se vuelven a descontar componentes.
 */
export async function assemble(input, actor) {
  return transaction(db => idempotent(db, input.clave, 'armado', actor, async () => {
    const { rows: [config] } = await db.query(`SELECT c.*, p.nombre FROM michoks_ext.producto_config c JOIN producto p USING(id_producto)
      WHERE c.id_producto=$1 FOR UPDATE OF p`, [input.id_producto]);
    if (!config || config.tipo !== 'compuesto') conflict('Solo se pueden armar productos compuestos.');
    if (config.modo_compuesto !== 'stock_propio') conflict('Este compuesto se arma al vender: no requiere armado previo.');
    const { rows: parts } = await db.query(`SELECT pc.id_componente, pc.cantidad, p.nombre, p.activo FROM michoks_ext.producto_componente pc
      JOIN producto p ON p.id_producto=pc.id_componente WHERE pc.id_producto=$1 ORDER BY pc.id_componente FOR UPDATE OF p`, [input.id_producto]);
    if (!parts.length) conflict('El compuesto no tiene componentes.');
    const { rows: [doc] } = await db.query(`INSERT INTO michoks_ext.documento_inventario(tipo,id_motivo_ajuste,id_usuario,observacion)
      VALUES('armado',(SELECT id_motivo_ajuste FROM michoks_ext.motivo_ajuste WHERE codigo='ARMADO'),$1,$2) RETURNING *`,
    [actor, input.observacion || `Armado de ${input.cantidad} × ${config.nombre}`]);
    const missing = [];
    const plans = [];
    for (const part of parts) {
      if (!part.activo) missing.push(`${part.nombre} está inactivo`);
      const need = Number(part.cantidad) * input.cantidad;
      const result = await plan(db, part.id_componente, need);
      if (result.pending > 0) missing.push(`${part.nombre}: faltan ${result.pending} de ${need}`);
      plans.push({ part, ...result });
    }
    if (missing.length) conflict('No alcanzan los componentes: ' + missing.join('; ') + '.');
    let expiry = null;
    for (const { part, slices } of plans) {
      for (const slice of slices) {
        if (slice.fecha_caducidad && (!expiry || toDate(slice.fecha_caducidad) < expiry)) expiry = toDate(slice.fecha_caducidad);
        await recordMovement(db, { id_existencia: slice.id_existencia, tipo: 'Salida por armado', signo: -1, cantidad: slice.cantidad,
          referencia: `Armado #${doc.id_documento} · ${config.nombre}`, actor, motivo: 'ARMADO', documento_tipo: 'armado', documento_id: doc.id_documento,
          observacion: `Componente ${part.nombre} para ${input.cantidad} caja(s)` });
      }
    }
    // La caja armada hereda la caducidad más próxima de sus componentes.
    const lot = await upsertLot(db, input.id_producto, { codigo_lote: `ARM-${doc.id_documento}`, fecha_caducidad: expiry,
      fecha_ingreso: today() });
    const stock = await ensureStock(db, input.id_producto, input.id_ubicacion, lot.id_lote);
    const movement = await recordMovement(db, { id_existencia: stock.id_existencia, tipo: 'Entrada por armado', signo: 1, cantidad: input.cantidad,
      referencia: `Armado #${doc.id_documento}`, actor, motivo: 'ARMADO', documento_tipo: 'armado', documento_id: doc.id_documento,
      observacion: `Lote ARM-${doc.id_documento}${expiry ? ' · vence ' + expiry : ''}` });
    await audit(db, { user: actor, action: 'armar', entity: 'producto', id: input.id_producto, detail: { cantidad: input.cantidad, documento: doc.id_documento } });
    return { id_armado: String(doc.id_documento), id_lote: String(lot.id_lote), codigo_lote: lot.codigo_lote, fecha_caducidad: expiry, saldo_producto: Number(movement.saldo_producto) };
  }));
}
