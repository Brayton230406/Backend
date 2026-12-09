-- RDA 3 · Empaque con el que cada proveedor vende cada producto.
-- producto_proveedor.costo sigue siendo el costo por unidad mínima (botella);
-- aquí se guarda el empaque habitual (six pack, jaba, caja…) y su precio, para que
-- Compras proponga el empaque y el costo sin que el usuario tenga que recordarlos.
-- Aditiva e idempotente: el arranque de Render puede repetirla.

CREATE TABLE IF NOT EXISTS michoks_ext.producto_proveedor_empaque (
    id_proveedor BIGINT NOT NULL,
    id_producto BIGINT NOT NULL,
    id_empaque BIGINT NOT NULL REFERENCES michoks_ext.empaque(id_empaque),
    costo_empaque NUMERIC(16,2) NOT NULL CHECK (costo_empaque >= 0),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (id_proveedor, id_producto),
    FOREIGN KEY (id_proveedor, id_producto)
        REFERENCES michoks.producto_proveedor(id_proveedor, id_producto) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_producto_proveedor_empaque_producto ON michoks_ext.producto_proveedor_empaque(id_producto);
