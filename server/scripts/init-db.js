import { purchaseReceivedInTransaction } from '../repositories/operations.repository.js';
import { readFile } from 'node:fs/promises';
import { pool, transaction } from '../config/db.js';

try {
  await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(682026)');
    const { rows: [{ present }] } = await db.query("SELECT to_regnamespace('michoks') IS NOT NULL AS present");
    if (!present) await db.query(await readFile(new URL('../../database/michoks-68.sql', import.meta.url), 'utf8'));
    const legacy = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema='michoks' AND table_name='producto' AND column_name='rotacion'");
    await db.query(await readFile(new URL('../prisma/migrations/20261203000000_simplificar_producto/migration.sql', import.meta.url), 'utf8'));
    // RDA 3: extensiones operativas idempotentes (michoks_ext) sobre la base existente de Render.
    await db.query(await readFile(new URL('../prisma/migrations/20261207000000_rda3_operacion/migration.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../prisma/migrations/20261209000000_empaque_proveedor/migration.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../prisma/migrations/20261210000000_entrega_factura/migration.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../prisma/migrations/20261211000000_tarifa_estandar/migration.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../prisma/migrations/20261212000000_reparto_estandar/migration.sql', import.meta.url), 'utf8'));
    if (legacy.rowCount) {
      // Ejemplo solicitado para la tienda de demostración existente, solo al actualizarla.
      const {rows:[demo]} = await db.query(`SELECT p.id_proveedor,u.id_ubicacion,m.id_marca,pr.id_presentacion
        FROM proveedor p CROSS JOIN ubicacion u CROSS JOIN marca m CROSS JOIN presentacion pr
        WHERE p.activo AND u.codigo='DEMO-01'
        ORDER BY (p.identificacion_fiscal='DEMO-R2-01') DESC,p.id_proveedor,
          (m.nombre='Marca Demo R2 01') DESC,m.id_marca,(pr.nombre ILIKE '%750%') DESC,pr.id_presentacion,u.id_ubicacion LIMIT 1`);
      if (demo) {
        const {rows:[product]} = await db.query(`INSERT INTO producto(id_marca,id_presentacion,sku,nombre,precio_base)
          VALUES($1,$2,'MICH-DEMO-BOT-01','Licor de mora · Demostración MICHOKS',12.50)
          ON CONFLICT(sku) DO NOTHING RETURNING id_producto`,[demo.id_marca,demo.id_presentacion]);
        if (product) await purchaseReceivedInTransaction(db,{...demo,solicitud:'e079673c-b806-4704-a2a2-cca2f4828786',
          items:[{id_producto:product.id_producto,cantidad:6,costo:'7.50',id_lote:null}]});
      }
    }
    await db.query(`INSERT INTO michoks.estado_pedido(nombre, es_anulado)
      VALUES ('Pendiente', false), ('Anulado', true) ON CONFLICT (nombre) DO NOTHING`);
  });
  console.log('Esquema disponible y estados iniciales preparados.');
} catch (error) {
  console.error(error.code || '', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
