// Núcleo de inventario del RDA 3: toda operación que cambia existencias pasa por aquí,
// dentro de la transacción del llamador, para que existencia, reserva y Kardex no diverjan.
import { HttpError } from '../lib/http.js';
import { businessToday } from '../config/db.js';
import { movementUpdatesStock } from '../models/inventory.model.js';

export const conflict = message => { throw new HttpError(409, message); };
const round3 = value => Math.round(Number(value) * 1000) / 1000;

export async function movementType(db, name, sign) {
  const { rows: [row] } = await db.query(`INSERT INTO tipo_movimiento(nombre,signo) VALUES($1,$2)
    ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *`, [name, sign]);
  if (row.signo !== sign) conflict('El signo del tipo de movimiento no corresponde a la operación.');
  return row.id_tipo_movimiento;
}

export async function reasonByCode(db, code) {
  const { rows: [row] } = await db.query('SELECT * FROM michoks_ext.motivo_ajuste WHERE codigo=$1', [code]);
  return row;
}

/** Registra un movimiento, actualiza la existencia y guarda saldo, responsable y motivo. */
export async function recordMovement(db, input) {
  const { id_existencia, tipo, signo, referencia } = input;
  const cantidad = round3(input.cantidad);
  if (!(cantidad > 0)) conflict('La cantidad del movimiento debe ser positiva.');
  const type = await movementType(db, tipo, signo);
  if (!await movementUpdatesStock(db)) {
    const changed = await db.query(`UPDATE existencia SET cantidad=cantidad+($1::numeric*$2)
      WHERE id_existencia=$3 AND cantidad+($1::numeric*$2)>=0`, [cantidad, signo, id_existencia]);
    if (!changed.rowCount) conflict('Existencias insuficientes en el lote o la ubicación seleccionados.');
  }
  const { rows: [movement] } = await db.query(`INSERT INTO movimiento_inventario(id_existencia,id_tipo_movimiento,cantidad,referencia)
    VALUES($1,$2,$3,$4) RETURNING *`, [id_existencia, type, cantidad, String(referencia).slice(0, 160)]);
  const { rows: [balance] } = await db.query(`SELECT e.cantidad AS saldo_existencia,
      (SELECT sum(x.cantidad) FROM existencia x JOIN producto_almacen q USING(id_producto_almacen) WHERE q.id_producto=pa.id_producto) AS saldo_producto
    FROM existencia e JOIN producto_almacen pa USING(id_producto_almacen) WHERE e.id_existencia=$1`, [id_existencia]);
  const reason = input.motivo ? await reasonByCode(db, input.motivo) : null;
  await db.query(`INSERT INTO michoks_ext.movimiento_detalle(id_movimiento_inventario,id_usuario,id_motivo_ajuste,observacion,
      fecha_efectiva,documento_tipo,documento_id,id_movimiento_corregido,saldo_existencia,saldo_producto)
    VALUES($1,$2,$3,$4,COALESCE($5::date,CURRENT_DATE),$6,$7,$8,$9,$10)`,
  [movement.id_movimiento_inventario, input.actor || null, reason?.id_motivo_ajuste || null, input.observacion || null,
    input.fecha_efectiva || null, input.documento_tipo || null, input.documento_id || null, input.corregido || null,
    balance.saldo_existencia, balance.saldo_producto]);
  return { ...movement, ...balance };
}

/** Política efectiva y su origen, para aplicarla y mostrarla al administrador. */
export async function policyOf(db, product) {
  const { rows: [row] } = await db.query(`SELECT michoks_ext.politica_salida($1) AS politica,
      michoks_ext.requiere_caducidad($1) AS requiere_caducidad,
      (SELECT politica_salida FROM michoks_ext.producto_config WHERE id_producto=$1) AS propia,
      (SELECT c.nombre FROM producto_categoria x JOIN categoria c USING(id_categoria)
         JOIN michoks_ext.categoria_config cc USING(id_categoria)
         WHERE x.id_producto=$1 AND cc.politica_salida IS NOT NULL ORDER BY x.id_categoria LIMIT 1) AS categoria`, [product]);
  const origen = row.propia ? 'producto' : row.categoria ? 'categoria' : 'predeterminada';
  return { ...row, origen };
}

/**
 * Existencias candidatas en el orden de salida: FEFO por caducidad, FIFO por fecha de ingreso.
 * Desempate estable: fecha de ingreso y luego id_existencia. Nunca incluye lotes vencidos.
 */
export async function candidates(db, product, policy) {
  const { rows } = await db.query(`SELECT e.id_existencia, e.id_lote, e.id_ubicacion, e.cantidad::numeric AS cantidad,
      l.codigo_lote, l.fecha_caducidad,
      COALESCE(ld.fecha_ingreso, (SELECT min(m.fecha)::date FROM movimiento_inventario m JOIN tipo_movimiento t USING(id_tipo_movimiento)
        WHERE m.id_existencia=e.id_existencia AND t.signo=1), DATE '1900-01-01') AS fecha_ingreso,
      e.cantidad - COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r WHERE r.id_existencia=e.id_existencia
        AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now())),0) AS libre
    FROM existencia e JOIN producto_almacen pa USING(id_producto_almacen)
    LEFT JOIN lote l USING(id_lote) LEFT JOIN michoks_ext.lote_detalle ld ON ld.id_lote=e.id_lote
    WHERE pa.id_producto=$1 AND e.cantidad>0 AND (l.fecha_caducidad IS NULL OR l.fecha_caducidad>=CURRENT_DATE)
    ORDER BY CASE WHEN $2::text='FEFO' THEN l.fecha_caducidad END ASC NULLS LAST, 7 ASC, e.id_existencia ASC
    FOR UPDATE OF e`, [product, policy]);
  return rows.map(row => ({ ...row, libre: round3(row.libre) }));
}

/** Divide una cantidad entre existencias libres siguiendo la política del producto. */
export async function plan(db, product, quantity) {
  const { politica } = await policyOf(db, product);
  let pending = round3(quantity);
  const slices = [];
  for (const entry of await candidates(db, product, politica)) {
    if (pending <= 0) break;
    const take = Math.min(pending, entry.libre);
    if (take > 0) { slices.push({ ...entry, cantidad: round3(take) }); pending = round3(pending - take); }
  }
  return { politica, slices, pending };
}

async function productName(db, product) {
  return (await db.query('SELECT nombre FROM producto WHERE id_producto=$1', [product])).rows[0]?.nombre || 'el producto';
}

/** Reserva una línea de pedido. Un compuesto que se arma al vender reserva sus componentes. */
export async function reserveLine(db, product, quantity, detail) {
  const { rows: [config] } = await db.query('SELECT * FROM michoks_ext.producto_config WHERE id_producto=$1', [product]);
  const parts = config?.modo_compuesto === 'armar_al_vender'
    ? (await db.query(`SELECT pc.id_componente AS id, pc.cantidad, p.activo FROM michoks_ext.producto_componente pc
        JOIN producto p ON p.id_producto=pc.id_componente WHERE pc.id_producto=$1 ORDER BY pc.id_componente FOR SHARE OF p`, [product])).rows
    : [{ id: product, cantidad: 1, activo: true }];
  if (!parts.length) conflict('El producto compuesto no tiene componentes configurados.');
  for (const part of parts) {
    if (!part.activo) conflict('Un componente del producto está inactivo.');
    const { slices, pending } = await plan(db, part.id, round3(quantity * Number(part.cantidad)));
    if (pending > 0) conflict(`Stock insuficiente para ${await productName(db, product)}.`);
    for (const slice of slices) {
      await db.query('INSERT INTO reserva_inventario(id_existencia,id_detalle_pedido,cantidad) VALUES($1,$2,$3)',
        [slice.id_existencia, detail, slice.cantidad]);
    }
  }
}

/** Unidades que debe reservar una línea (cantidad × suma de componentes en los kits). */
export async function expectedReservation(db, product, quantity) {
  const { rows: [row] } = await db.query(`SELECT CASE WHEN c.modo_compuesto='armar_al_vender'
      THEN (SELECT sum(cantidad) FROM michoks_ext.producto_componente WHERE id_producto=$1) ELSE 1 END AS factor
    FROM (SELECT 1) x LEFT JOIN michoks_ext.producto_config c ON c.id_producto=$1`, [product]);
  return round3(Number(quantity) * Number(row.factor || 1));
}

export async function ensureStock(db, product, location, lot) {
  const { rows: [bin] } = await db.query('SELECT id_almacen FROM ubicacion WHERE id_ubicacion=$1', [location]);
  if (!bin) throw new HttpError(422, 'Selecciona una ubicación existente.');
  if (lot && !(await db.query('SELECT 1 FROM lote WHERE id_lote=$1 AND id_producto=$2', [lot, product])).rowCount)
    conflict('El lote debe pertenecer al producto.');
  const { rows: [placement] } = await db.query(`INSERT INTO producto_almacen(id_producto,id_almacen) VALUES($1,$2)
    ON CONFLICT(id_producto,id_almacen) DO UPDATE SET id_producto=EXCLUDED.id_producto RETURNING id_producto_almacen`, [product, bin.id_almacen]);
  const target = lot ? '(id_producto_almacen,id_ubicacion,id_lote) WHERE id_lote IS NOT NULL' : '(id_producto_almacen,id_ubicacion) WHERE id_lote IS NULL';
  return (await db.query(`INSERT INTO existencia(id_producto_almacen,id_ubicacion,id_lote,cantidad) VALUES($1,$2,$3,0)
    ON CONFLICT ${target} DO UPDATE SET id_ubicacion=EXCLUDED.id_ubicacion RETURNING *`, [placement.id_producto_almacen, location, lot || null])).rows[0];
}

/** Crea o reutiliza un lote con su fecha de ingreso. Valida la coherencia entre fechas. */
/** Código de lote automático: L-AAAAMMDD-NN, consecutivo por producto y día de ingreso. */
export async function autoLotCode(db, product, ingreso = businessToday()) {
  const base = 'L-' + String(ingreso).replaceAll('-', '') + '-';
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['lote:' + product + ':' + base]);
  const { rows: [{ n }] } = await db.query(`SELECT COALESCE(max(substring(codigo_lote FROM '\\d+$')::int),0)+1 AS n
    FROM lote WHERE id_producto=$1 AND codigo_lote LIKE $2 AND codigo_lote ~ '-\\d+$'`, [product, base + '%']);
  return base + String(n).padStart(2, '0');
}

export async function upsertLot(db, product, { codigo_lote, fecha_caducidad, fecha_ingreso, id_proveedor }) {
  const ingreso = fecha_ingreso || businessToday();
  if (!codigo_lote) codigo_lote = await autoLotCode(db, product, ingreso);
  if (fecha_caducidad && fecha_caducidad < ingreso) throw new HttpError(422, 'La fecha de caducidad no puede ser anterior a la fecha de ingreso.');
  const { rows: [lot] } = await db.query(`INSERT INTO lote(id_producto,codigo_lote,fecha_caducidad) VALUES($1,$2,$3)
    ON CONFLICT(id_producto,codigo_lote) DO UPDATE SET codigo_lote=EXCLUDED.codigo_lote RETURNING *`, [product, codigo_lote, fecha_caducidad || null]);
  if (String(lot.fecha_caducidad ? toDate(lot.fecha_caducidad) : '') !== String(fecha_caducidad || ''))
    conflict(`El lote ${codigo_lote} ya existe con otra fecha de caducidad.`);
  await db.query(`INSERT INTO michoks_ext.lote_detalle(id_lote,fecha_ingreso,id_proveedor) VALUES($1,$2,$3)
    ON CONFLICT(id_lote) DO NOTHING`, [lot.id_lote, ingreso, id_proveedor || null]);
  return lot;
}

export function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-');
  return String(value).slice(0, 10);
}

/** Devuelve el resultado guardado si la misma clave ya se procesó (doble clic o reintento tras un corte). */
export async function idempotent(db, key, operation, user, work) {
  if (!key) return work();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['idem:' + key]);
  const { rows: [previous] } = await db.query('SELECT operacion,resultado FROM michoks_ext.solicitud_idempotente WHERE clave=$1', [key]);
  if (previous) {
    if (previous.operacion !== operation) conflict('La clave de solicitud ya se usó en otra operación.');
    return { ...previous.resultado, repetida: true };
  }
  const result = await work();
  await db.query('INSERT INTO michoks_ext.solicitud_idempotente(clave,operacion,id_usuario,resultado) VALUES($1,$2,$3,$4)',
    [key, operation, user || null, JSON.stringify(result, (_k, v) => typeof v === 'bigint' ? v.toString() : v)]);
  return result;
}

export async function audit(db, { user, action, entity, id, reason, detail }) {
  await db.query(`INSERT INTO michoks_ext.auditoria(id_usuario,accion,entidad,id_entidad,motivo,detalle) VALUES($1,$2,$3,$4,$5,$6)`,
    [user || null, action, entity, id == null ? null : String(id), reason || null, JSON.stringify(detail || {})]);
}

export async function stateId(db, table, name, extra = {}) {
  const columns = Object.keys(extra);
  const { rows: [row] } = await db.query(`INSERT INTO ${table}(nombre${columns.map(c => ',' + c).join('')})
    VALUES($1${columns.map((_, i) => ',$' + (i + 2)).join('')})
    ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING *`, [name, ...Object.values(extra)]);
  return row;
}
