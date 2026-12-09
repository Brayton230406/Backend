-- RDA 3 · Cargo de entrega a domicilio dentro de la factura.
-- detalle_factura exige una línea de pedido de origen, así que la entrega se guarda aparte y se suma
-- al subtotal y al total de la cabecera (se cumple total = subtotal - descuento + impuesto). La tarifa
-- se cobra tal cual, sin IVA adicional, igual que se muestra al cliente en el checkout.
-- Aditiva e idempotente: el arranque de Render puede repetirla. Las facturas ya emitidas no se modifican.

CREATE TABLE IF NOT EXISTS michoks_ext.factura_entrega (
    id_factura BIGINT PRIMARY KEY REFERENCES michoks.factura(id_factura) ON DELETE CASCADE,
    descripcion VARCHAR(120) NOT NULL DEFAULT 'Entrega a domicilio',
    importe NUMERIC(16,2) NOT NULL CHECK (importe > 0)
);
