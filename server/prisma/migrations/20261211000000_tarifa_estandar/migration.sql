-- Tarifa estándar de entrega a domicilio: la misma que se cobra en la factura (USD 3,00).
-- Sin una tarifa vigente no se podía despachar ningún pedido a domicilio. Idempotente.
INSERT INTO michoks.zona_delivery(nombre, cobertura, activo)
VALUES ('Cobertura MICHOKS', 'Entrega a domicilio estándar de la tienda', TRUE)
ON CONFLICT (nombre) DO NOTHING;

INSERT INTO michoks.tarifa_delivery(id_zona_delivery, importe, moneda, vigente_desde)
SELECT z.id_zona_delivery, 3.00, 'USD', TIMESTAMPTZ '2026-01-01 00:00:00+00'
FROM michoks.zona_delivery z
WHERE z.nombre = 'Cobertura MICHOKS'
  AND NOT EXISTS (SELECT 1 FROM michoks.tarifa_delivery t WHERE t.id_zona_delivery = z.id_zona_delivery
                  AND t.vigente_desde <= now() AND (t.vigente_hasta IS NULL OR t.vigente_hasta > now()));
