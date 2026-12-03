// Available units for the product aliased as p, excluding expired lots and active reservations.
export const availableStockSql = `COALESCE((SELECT sum(GREATEST(0,e.cantidad-COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r
 WHERE r.id_existencia=e.id_existencia AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now())),0)))
 FROM existencia e JOIN producto_almacen pa USING(id_producto_almacen) LEFT JOIN lote l USING(id_lote)
 WHERE pa.id_producto=p.id_producto AND (l.fecha_caducidad IS NULL OR l.fecha_caducidad>=CURRENT_DATE)),0)::float8`;
