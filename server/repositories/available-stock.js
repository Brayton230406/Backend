// Unidades vendibles del producto con alias p: excluye lotes vencidos y reservas activas.
// Los compuestos que se arman al vender dependen del componente con menos unidades suficientes.
export const availableStockSql = `COALESCE(michoks_ext.disponible(p.id_producto),0)::float8`;
// Condición única de publicación compartida por catálogo, detalle, carrito y pedidos.
export const visibleSql = `michoks_ext.visible_en_tienda(p.id_producto)`;
