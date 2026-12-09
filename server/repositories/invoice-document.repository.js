// Factura para ver e imprimir: cabecera con los datos fiscales congelados al emitirla, líneas con su IVA,
// entrega, pagos aplicados y nota de crédito. Solo se entrega cuando la factura está pagada por completo.
import { pool } from '../config/db.js';
import { HttpError } from '../lib/http.js';

const paidSql = `COALESCE((SELECT sum(a.importe_aplicado) FROM aplicacion_pago_factura a JOIN pago g USING(id_pago)
  JOIN estado_pago ep USING(id_estado_pago) WHERE a.id_factura=f.id_factura AND ep.es_confirmado),0)`;

/**
 * Busca la factura por su id (administración) o por el pedido de un cliente (la vigente o, si no hay, la última).
 * @param {{ id_factura?: number, id_pedido?: number, customer?: number }} where
 */
export async function invoiceDocument({ id_factura = null, id_pedido = null, customer = null }) {
  const { rows: [bill] } = await pool.query(`SELECT f.id_factura::text, f.numero, f.fecha_emision, f.moneda,
      f.tipo_identificacion_snapshot AS tipo_identificacion, f.identificacion_snapshot AS identificacion,
      f.razon_social_snapshot AS razon_social, f.direccion_fiscal_snapshot AS direccion_fiscal, f.email_snapshot AS email,
      f.subtotal::text, f.descuento::text, f.impuesto::text, f.total::text, e.nombre AS estado, e.es_anulado,
      fe.importe::text AS entrega, ${paidSql}::text AS pagado,
      p.id_pedido::text, p.fecha AS fecha_pedido, p.modalidad_entrega, s.nombre AS estado_pedido,
      d.direccion AS direccion_entrega, d.ciudad AS ciudad_entrega
    FROM factura f JOIN estado_factura e USING(id_estado_factura) JOIN pedido p USING(id_pedido)
    JOIN estado_pedido s ON s.id_estado_pedido=p.id_estado_pedido
    LEFT JOIN direccion d ON d.id_direccion=p.id_direccion
    LEFT JOIN michoks_ext.factura_entrega fe ON fe.id_factura=f.id_factura
    WHERE ($1::bigint IS NULL OR f.id_factura=$1) AND ($2::bigint IS NULL OR f.id_pedido=$2) AND ($3::bigint IS NULL OR p.id_cliente=$3)
    ORDER BY e.es_anulado, f.id_factura DESC LIMIT 1`, [id_factura, id_pedido, customer]);
  if (!bill) throw new HttpError(404, 'Factura no encontrada.');
  if (Number(bill.pagado) < Number(bill.total)) {
    throw new HttpError(409, 'La factura se podrá ver cuando el pedido esté pagado.');
  }
  const [lines, payments, note] = await Promise.all([
    pool.query(`SELECT df.id_detalle_factura::text, df.descripcion, df.cantidad::float8 AS cantidad, df.precio_unitario::text,
        df.descuento::text, df.base_imponible::text, df.impuesto::text, df.total_linea::text,
        (SELECT max(i.tasa_aplicada)::text FROM detalle_factura_impuesto i WHERE i.id_detalle_factura=df.id_detalle_factura) AS tasa,
        pr.sku,
        COALESCE((SELECT json_agg(json_build_object('nombre', c.nombre, 'cantidad', pc.cantidad::float8) ORDER BY c.nombre)
          FROM michoks_ext.producto_componente pc JOIN producto c ON c.id_producto=pc.id_componente
          WHERE pc.id_producto=dp.id_producto), '[]') AS componentes
      FROM detalle_factura df JOIN detalle_pedido dp USING(id_detalle_pedido) JOIN producto pr ON pr.id_producto=dp.id_producto
      WHERE df.id_factura=$1 ORDER BY df.id_detalle_factura`, [bill.id_factura]),
    pool.query(`SELECT g.fecha, m.nombre AS metodo, a.importe_aplicado::text AS importe, g.referencia_externa AS referencia
      FROM aplicacion_pago_factura a JOIN pago g USING(id_pago) JOIN estado_pago ep USING(id_estado_pago)
      JOIN metodo_pago m USING(id_metodo_pago) WHERE a.id_factura=$1 AND ep.es_confirmado ORDER BY g.fecha`, [bill.id_factura]),
    pool.query(`SELECT numero, fecha, motivo, total::text FROM nota_credito WHERE id_factura=$1 AND NOT anulada
      ORDER BY id_nota_credito DESC LIMIT 1`, [bill.id_factura]),
  ]);
  return { ...bill, lineas: lines.rows, pagos: payments.rows, nota_credito: note.rows[0] || null };
}
