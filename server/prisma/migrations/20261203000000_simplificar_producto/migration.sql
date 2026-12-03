-- Conservar los valores históricos fuera del esquema que administra la tienda.
CREATE SCHEMA IF NOT EXISTS michoks_archivo;
CREATE TABLE IF NOT EXISTS michoks_archivo.producto_configuracion (
    id_producto bigint PRIMARY KEY REFERENCES michoks.producto(id_producto) ON DELETE CASCADE,
    ingredientes text,
    rotacion varchar(4) NOT NULL
);
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='michoks'
               AND table_name='producto' AND column_name='rotacion') THEN
        INSERT INTO michoks_archivo.producto_configuracion
            SELECT id_producto, ingredientes, rotacion FROM michoks.producto
            WHERE ingredientes IS NOT NULL OR rotacion <> 'FEFO'
            ON CONFLICT (id_producto) DO NOTHING;
        ALTER TABLE michoks.producto DROP COLUMN ingredientes, DROP COLUMN rotacion;
    END IF;
END $$;
