-- Transportista estándar para entregas a domicilio. En una instalación limpia no había ninguno
-- y el diálogo de despacho no tenía opciones para un pedido a domicilio. Idempotente.
INSERT INTO michoks.transportista(nombre, activo)
VALUES ('Reparto MICHOKS', TRUE)
ON CONFLICT (nombre) DO NOTHING;
