// Datos ficticios del RDA 3 para un AMBIENTE DE PRUEBAS. Crea movimientos de inventario: no usar en producción.
// Uso: RDA3_DEMO=true npm run db:demo-rda3
import { pool, transaction, businessToday } from '../config/db.js';
import { save } from '../repositories/admin-products.repository.js';
import { purchaseReceivedInTransaction } from '../repositories/operations.repository.js';
import { randomUUID } from 'node:crypto';

if (process.env.RDA3_DEMO !== 'true' || process.env.NODE_ENV === 'production') {
  console.error('Define RDA3_DEMO=true y usa una base de pruebas (NODE_ENV distinto de production).');
  process.exit(1);
}
const day = businessToday;

try {
  const { rows: [already] } = await pool.query("SELECT 1 FROM producto WHERE sku='RDA3-COCA-500'");
  if (already) { console.log('Los datos del RDA 3 ya existen.'); process.exit(0); }
  const ids = await transaction(async db => {
    const q = async (sql, params) => (await db.query(sql, params)).rows[0];
    const ml = await q("INSERT INTO unidad_medida(nombre,simbolo) VALUES('Mililitro','ml') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_unidad_medida");
    const size = async (nombre, cantidad, pack = 1) => (await q(`INSERT INTO presentacion(id_unidad_medida,nombre,cantidad,unidades_pack) VALUES($1,$2,$3,$4)
      ON CONFLICT(nombre,id_unidad_medida,cantidad,unidades_pack) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_presentacion`, [ml.id_unidad_medida, nombre, cantidad, pack])).id_presentacion;
    const brand = async nombre => (await q('INSERT INTO marca(nombre) VALUES($1) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_marca', [nombre])).id_marca;
    const category = async (nombre, politica, caducidad) => {
      const { id_categoria } = await q('INSERT INTO categoria(nombre) VALUES($1) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_categoria', [nombre]);
      await db.query(`INSERT INTO michoks_ext.categoria_config(id_categoria,politica_salida,requiere_caducidad) VALUES($1,$2,$3)
        ON CONFLICT(id_categoria) DO NOTHING`, [id_categoria, politica, caducidad]);
      return id_categoria;
    };
    const terms = await q("INSERT INTO condicion_pago(nombre,dias_credito) VALUES('Crédito 30 días',30) ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_condicion_pago");
    const supplier = async (razon, ruc) => (await q(`INSERT INTO proveedor(id_condicion_pago,razon_social,identificacion_fiscal) VALUES($1,$2,$3)
      ON CONFLICT(identificacion_fiscal) DO UPDATE SET razon_social=EXCLUDED.razon_social RETURNING id_proveedor`, [terms.id_condicion_pago, razon, ruc])).id_proveedor;
    const wh = await q("INSERT INTO almacen(nombre,direccion) VALUES('MICHOKS · Bodega central','Av. 10 de Agosto y Colón, Quito') ON CONFLICT(nombre) DO UPDATE SET nombre=EXCLUDED.nombre RETURNING id_almacen");
    const bin = await q("INSERT INTO ubicacion(id_almacen,codigo,descripcion) VALUES($1,'PERCHA-A1','Percha principal') ON CONFLICT(id_almacen,codigo) DO UPDATE SET codigo=EXCLUDED.codigo RETURNING id_ubicacion", [wh.id_almacen]);
    return {
      bin: String(bin.id_ubicacion),
      s500: await size('Botella 500 ml', 500), s700: await size('Botella 700 ml', 700), s750: await size('Botella 750 ml', 750),
      s330: await size('Botella 330 ml', 330), six: await size('Six pack 6 × 330 ml', 1980, 6), box: await size('Caja surtida 12 × 700 ml', 8400, 12),
      coke: await brand('Coca-Cola'), zhumir: await brand('Zhumir'), jw: await brand('Johnnie Walker'), corona: await brand('Corona'),
      mixers: await category('Mezcladores y gaseosas', 'FEFO', true), zhumirCat: await category('Zhumir', 'FIFO', false),
      whisky: await category('Whisky', 'FIFO', false), beer: await category('Cervezas', 'FEFO', true),
      arca: await supplier('Arca Continental Ecuador (prueba)', 'RDA3-0990000001'),
      dolser: await supplier('Destilería Zhumir (prueba)', 'RDA3-0190000002'),
      diageo: await supplier('Importadora de licores (prueba)', 'RDA3-1790000003'),
    };
  });
  const product = (data) => save(null, { descripcion: null, activo: true, publicado: true, categorias: [], politica_salida: null, requiere_caducidad: null,
    tipo: 'simple', modo_compuesto: null, componentes: [], imagen: null, ...data }, null);
  const coca = await product({ nombre: 'Coca-Cola Original 500 ml', sku: 'RDA3-COCA-500', id_marca: ids.coke, id_presentacion: ids.s500, precio_base: '1.00',
    descripcion: 'Gaseosa para acompañar tus tragos.', categorias: [ids.mixers], proveedores: [{ id_proveedor: ids.arca, costo: '0.55', codigo_proveedor: 'CC500' }] });
  const whisky = await product({ nombre: 'Whisky Johnnie Walker Black Label 750 ml', sku: 'RDA3-JW-BLACK', id_marca: ids.jw, id_presentacion: ids.s750, precio_base: '48.90',
    categorias: [ids.whisky], proveedores: [{ id_proveedor: ids.diageo, costo: '32.00' }] });
  const flavor = (name, sku) => product({ nombre: `Zhumir ${name} 700 ml`, sku, id_marca: ids.zhumir, id_presentacion: ids.s700, precio_base: '7.25',
    categorias: [ids.zhumirCat], proveedores: [{ id_proveedor: ids.dolser, costo: '4.10' }] });
  const coco = await flavor('Coco', 'RDA3-ZH-COCO'), pink = await flavor('Pink', 'RDA3-ZH-PINK'), maracuya = await flavor('Maracuyá', 'RDA3-ZH-MARA');
  const parts = [coco, pink, maracuya].map(p => ({ id_componente: p.id_producto, cantidad: 4 }));
  await product({ nombre: 'Caja surtida Zhumir x12 (se arma al vender)', sku: 'RDA3-ZH-KIT', id_marca: ids.zhumir, id_presentacion: ids.box, precio_base: '82.00',
    categorias: [ids.zhumirCat], proveedores: [], tipo: 'compuesto', modo_compuesto: 'armar_al_vender', componentes: parts,
    descripcion: '4 Coco, 4 Pink y 4 Maracuyá. Disponibilidad según el sabor con menos botellas.' });
  const ready = await product({ nombre: 'Caja surtida Zhumir x12 (armada o del proveedor)', sku: 'RDA3-ZH-CAJA', id_marca: ids.zhumir, id_presentacion: ids.box, precio_base: '80.00',
    categorias: [ids.zhumirCat], proveedores: [{ id_proveedor: ids.dolser, costo: '50.00' }], tipo: 'compuesto', modo_compuesto: 'stock_propio', componentes: parts });
  const corona = await product({ nombre: 'Cerveza Corona botella 330 ml', sku: 'RDA3-CORONA-330', id_marca: ids.corona, id_presentacion: ids.s330, precio_base: '1.60',
    categorias: [ids.beer], proveedores: [{ id_proveedor: ids.arca, costo: '0.95' }] });
  // Unidad mínima: el six pack se vende como unidad comercial pero descuenta 6 botellas del inventario.
  await product({ nombre: 'Cerveza Corona six pack 6 × 330 ml', sku: 'RDA3-CORONA-6', id_marca: ids.corona, id_presentacion: ids.six, precio_base: '8.90',
    categorias: [ids.beer], proveedores: [], tipo: 'compuesto', modo_compuesto: 'armar_al_vender', componentes: [{ id_componente: corona.id_producto, cantidad: 6 }] });

  await transaction(async db => {
    const buy = (supplier, product, cantidad, costo, lote, unidades = 1) => purchaseReceivedInTransaction(db, { id_proveedor: supplier, id_ubicacion: ids.bin,
      solicitud: randomUUID(), items: [{ id_producto: product, cantidad: cantidad * unidades, costo, unidadesPorCompra: unidades, lote }] });
    // Coca-Cola: dos lotes con orden de ingreso y caducidad cruzados para demostrar FEFO.
    await buy(ids.arca, coca.id_producto, 24, '0.55', { codigo_lote: 'CC-2611-A', fecha_ingreso: day(-25), fecha_caducidad: day(120) });
    await buy(ids.arca, coca.id_producto, 24, '0.55', { codigo_lote: 'CC-2612-B', fecha_ingreso: day(-6), fecha_caducidad: day(40) });
    // Lote que vencerá: se registra vigente y luego se simula el paso del tiempo.
    await buy(ids.arca, coca.id_producto, 6, '0.55', { codigo_lote: 'CC-2609-V', fecha_ingreso: day(-70), fecha_caducidad: day(3) });
    await db.query("UPDATE lote SET fecha_caducidad=$1 WHERE codigo_lote='CC-2609-V'", [day(-2)]);
    // Whisky FIFO: el lote más antiguo sale primero aunque el otro tenga caducidad más próxima.
    await buy(ids.diageo, whisky.id_producto, 6, '32.00', { codigo_lote: 'JW-2510', fecha_ingreso: day(-60), fecha_caducidad: day(1500) });
    await buy(ids.diageo, whisky.id_producto, 6, '32.00', { codigo_lote: 'JW-2611', fecha_ingreso: day(-15), fecha_caducidad: day(900) });
    // Zhumir por sabor: Maracuyá limita la caja surtida.
    await buy(ids.dolser, coco.id_producto, 12, '4.10', { codigo_lote: 'ZH-COCO-01' });
    await buy(ids.dolser, pink.id_producto, 8, '4.10', { codigo_lote: 'ZH-PINK-01' });
    await buy(ids.dolser, maracuya.id_producto, 5, '4.10', { codigo_lote: 'ZH-MARA-01' });
    // Caja que el proveedor entrega lista.
    await buy(ids.dolser, ready.id_producto, 2, '50.00', { codigo_lote: 'ZH-CAJA-PROV-01' });
    // Corona comprada por jabas de 12: el inventario guarda botellas (unidad mínima).
    await buy(ids.arca, corona.id_producto, 2, '11.40', { codigo_lote: 'COR-2612', fecha_ingreso: day(-3), fecha_caducidad: day(180) }, 12);
  });
  console.log(JSON.stringify({ productos: ['Coca-Cola', 'Whisky', 'Zhumir Coco/Pink/Maracuyá', 'Caja surtida (2 modos)', 'Corona botella y six pack'], ubicacion: 'PERCHA-A1' }));
} catch (error) {
  console.error(error.code || '', error.message, error.fields ? JSON.stringify(error.fields) : '');
  process.exitCode = 1;
} finally {
  await pool.end();
}
