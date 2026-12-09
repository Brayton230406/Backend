// CRUD administrativo de productos (demostración principal del RDA 3).
import { pool, transaction } from '../config/db.js';
import { HttpError } from '../lib/http.js';
import { catalogStatus } from '../lib/catalog-status.js';
import { occasionCategories } from '../models/catalog-occasions.js';
import { recordMovement, ensureStock, upsertLot, audit, policyOf, conflict } from './inventory.core.js';

const occasions = Object.values(occasionCategories);

// SKU automático: secuencia propia MCH-0001, MCH-0002… que continúa desde el último asignado.
const SKU_PREFIX = 'MCH-';
async function lastSequenceSku(db) {
  const { rows: [row] } = await db.query(`SELECT sku, substring(sku FROM '^MCH-(\\d{1,9})$')::bigint AS n FROM producto
    WHERE sku ~ '^MCH-\\d{1,9}$' ORDER BY n DESC LIMIT 1`);
  return row || null;
}
const formatSku = (n, width = 4) => SKU_PREFIX + String(n).padStart(width, '0');

/** Vista previa para el formulario: el SKU definitivo se asigna al guardar (con bloqueo, sin duplicados). */
export async function nextSku(db = pool) {
  const last = await lastSequenceSku(db);
  return { sku: formatSku(Number(last?.n || 0) + 1), ultimo: last?.sku || null };
}
async function assignSku(db) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('michoks.producto.sku'))");
  let n = Number((await lastSequenceSku(db))?.n || 0) + 1;
  while ((await db.query('SELECT 1 FROM producto WHERE sku=$1', [formatSku(n)])).rowCount) n += 1;
  return formatSku(n);
}

/** Código del producto para ese proveedor: si nadie lo escribió, se usa el SKU (único por proveedor). */
async function supplierCode(db, supplier, product, sku, given) {
  if (given) return given;
  const { rows: [current] } = await db.query('SELECT codigo_proveedor FROM producto_proveedor WHERE id_proveedor=$1 AND id_producto=$2', [supplier, product]);
  if (current?.codigo_proveedor) return current.codigo_proveedor;
  const taken = await db.query('SELECT 1 FROM producto_proveedor WHERE id_proveedor=$1 AND codigo_proveedor=$2 AND id_producto<>$3', [supplier, sku, product]);
  return taken.rowCount ? `${sku}-${product}` : sku;
}

const summary = `SELECT p.id_producto::text, p.sku, p.nombre, p.descripcion, p.precio_base::text, p.activo,
  COALESCE(c.publicado,TRUE) AS publicado, COALESCE(c.tipo,'simple') AS tipo, c.modo_compuesto,
  m.id_marca::text, m.nombre AS marca, pre.id_presentacion::text, pre.nombre AS presentacion, pre.cantidad::text AS presentacion_cantidad,
  pre.unidades_pack, um.simbolo AS unidad,
  ARRAY(SELECT cat.nombre FROM producto_categoria x JOIN categoria cat USING(id_categoria)
        WHERE x.id_producto=p.id_producto AND cat.nombre <> ALL($1::text[]) ORDER BY cat.nombre) AS categorias,
  COALESCE((SELECT json_agg(json_build_object('id_proveedor',pv.id_proveedor::text,'razon_social',pv.razon_social,'activo',pv.activo) ORDER BY pv.razon_social)
        FROM producto_proveedor pp JOIN proveedor pv USING(id_proveedor) WHERE pp.id_producto=p.id_producto),'[]') AS proveedores,
  michoks_ext.politica_salida(p.id_producto) AS politica, michoks_ext.requiere_caducidad(p.id_producto) AS requiere_caducidad,
  michoks_ext.disponible(p.id_producto)::float8 AS disponible,
  COALESCE(st.existencia,0)::float8 AS existencia, COALESCE(st.vencido,0)::float8 AS vencido, COALESCE(st.sin_lote,0)::float8 AS sin_lote,
  COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r JOIN existencia e USING(id_existencia) JOIN producto_almacen q USING(id_producto_almacen)
        WHERE q.id_producto=p.id_producto AND r.activa AND (r.vence_en IS NULL OR r.vence_en>now())),0)::float8 AS reservado,
  (SELECT count(*) FROM michoks_ext.producto_componente pc WHERE pc.id_producto=p.id_producto)::int AS componentes,
  (SELECT count(*) FROM michoks_ext.producto_componente pc JOIN producto cp ON cp.id_producto=pc.id_componente
        WHERE pc.id_producto=p.id_producto AND NOT cp.activo)::int AS componentes_inactivos,
  COALESCE((SELECT i.ruta FROM imagen_producto i WHERE i.id_producto=p.id_producto ORDER BY i.orden LIMIT 1),'') AS imagen
FROM producto p JOIN marca m USING(id_marca) JOIN presentacion pre USING(id_presentacion) JOIN unidad_medida um USING(id_unidad_medida)
LEFT JOIN michoks_ext.producto_config c ON c.id_producto=p.id_producto
LEFT JOIN LATERAL (SELECT sum(e.cantidad) AS existencia,
    sum(e.cantidad) FILTER (WHERE l.fecha_caducidad < CURRENT_DATE) AS vencido,
    sum(e.cantidad) FILTER (WHERE e.id_lote IS NULL) AS sin_lote
  FROM existencia e JOIN producto_almacen q USING(id_producto_almacen) LEFT JOIN lote l USING(id_lote)
  WHERE q.id_producto=p.id_producto) st ON TRUE`;

const estados = {
  visible: 'michoks_ext.visible_en_tienda(p.id_producto)',
  en_venta: 'michoks_ext.visible_en_tienda(p.id_producto) AND michoks_ext.disponible(p.id_producto)>=1',
  agotado: 'michoks_ext.visible_en_tienda(p.id_producto) AND michoks_ext.disponible(p.id_producto)<1',
  oculto: 'p.activo AND NOT michoks_ext.visible_en_tienda(p.id_producto)',
  inactivo: 'NOT p.activo',
  vencidos: 'COALESCE(st.vencido,0)>0',
  compuestos: "c.tipo='compuesto'",
};

const decorate = row => ({ ...row, estado_catalogo: catalogStatus(row) });

export async function list({ q, estado, categoria, proveedor, limit, offset }) {
  const params = [occasions];
  const where = [];
  if (q) {
    params.push('%' + q.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
    where.push(`translate(lower(p.nombre||' '||p.sku||' '||m.nombre),'áéíóúüñ','aeiouun') LIKE $${params.length} ESCAPE '\\'`);
  }
  if (estado) where.push(estados[estado]);
  if (categoria) { params.push(categoria); where.push(`EXISTS(SELECT 1 FROM producto_categoria x WHERE x.id_producto=p.id_producto AND x.id_categoria=$${params.length})`); }
  if (proveedor) { params.push(proveedor); where.push(`EXISTS(SELECT 1 FROM producto_proveedor x WHERE x.id_producto=p.id_producto AND x.id_proveedor=$${params.length})`); }
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const { rows } = await pool.query(`${summary}${filter} ORDER BY p.nombre, p.id_producto LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM producto p JOIN marca m USING(id_marca)
    LEFT JOIN michoks_ext.producto_config c ON c.id_producto=p.id_producto
    LEFT JOIN LATERAL (SELECT sum(e.cantidad) FILTER (WHERE l.fecha_caducidad < CURRENT_DATE) AS vencido FROM existencia e
      JOIN producto_almacen q USING(id_producto_almacen) LEFT JOIN lote l USING(id_lote) WHERE q.id_producto=p.id_producto) st ON TRUE
    WHERE $1::text[] IS NOT NULL${where.length ? ' AND ' + where.join(' AND ') : ''}`, params);
  return { rows: rows.map(decorate), total };
}

// Con el pool las consultas van en paralelo; dentro de una transacción (un solo cliente) se ejecutan en orden.
async function inOrder(db, tasks) {
  if (db === pool) return Promise.all(tasks.map(task => task()));
  const results = [];
  for (const task of tasks) results.push(await task());
  return results;
}

export async function get(id, db = pool) {
  const { rows: [row] } = await db.query(`${summary} WHERE p.id_producto=$2`, [occasions, id]);
  if (!row) throw new HttpError(404, 'Producto no encontrado.');
  const [categories, suppliers, parts, lots, policy] = await inOrder(db, [
    () => db.query(`SELECT c.id_categoria::text, c.nombre FROM producto_categoria x JOIN categoria c USING(id_categoria)
      WHERE x.id_producto=$1 AND c.nombre <> ALL($2::text[]) ORDER BY c.nombre`, [id, occasions]),
    () => db.query(`SELECT pp.id_proveedor::text, pv.razon_social, pv.activo, pp.costo::text, pp.codigo_proveedor,
        pe.id_empaque::text, pe.costo_empaque::text, em.nombre AS empaque, em.unidades AS unidades_empaque
      FROM producto_proveedor pp JOIN proveedor pv USING(id_proveedor)
      LEFT JOIN michoks_ext.producto_proveedor_empaque pe ON pe.id_proveedor=pp.id_proveedor AND pe.id_producto=pp.id_producto
      LEFT JOIN michoks_ext.empaque em ON em.id_empaque=pe.id_empaque
      WHERE pp.id_producto=$1 ORDER BY pv.razon_social`, [id]),
    () => db.query(`SELECT pc.id_componente::text, cp.nombre, cp.sku, cp.activo, pc.cantidad::int,
        michoks_ext.disponible_propio(pc.id_componente)::float8 AS disponible,
        floor(michoks_ext.disponible_propio(pc.id_componente)/pc.cantidad)::int AS alcanza_para
      FROM michoks_ext.producto_componente pc JOIN producto cp ON cp.id_producto=pc.id_componente
      WHERE pc.id_producto=$1 ORDER BY cp.nombre`, [id]),
    () => db.query(`SELECT e.id_existencia::text, l.id_lote::text, l.codigo_lote, l.fecha_caducidad::text, ld.fecha_ingreso::text,
        a.nombre AS almacen, u.codigo AS ubicacion, u.id_ubicacion::text, e.cantidad::float8 AS cantidad,
        COALESCE((SELECT sum(r.cantidad) FROM reserva_inventario r WHERE r.id_existencia=e.id_existencia AND r.activa
          AND (r.vence_en IS NULL OR r.vence_en>now())),0)::float8 AS reservado,
        (l.fecha_caducidad < CURRENT_DATE) AS vencido
      FROM existencia e JOIN producto_almacen q USING(id_producto_almacen) JOIN ubicacion u USING(id_ubicacion)
      JOIN almacen a ON a.id_almacen=u.id_almacen LEFT JOIN lote l USING(id_lote) LEFT JOIN michoks_ext.lote_detalle ld ON ld.id_lote=l.id_lote
      WHERE q.id_producto=$1 AND (e.cantidad>0 OR l.id_lote IS NOT NULL)
      ORDER BY l.fecha_caducidad NULLS LAST, ld.fecha_ingreso NULLS LAST, e.id_existencia`, [id]),
    () => policyOf(db, id),
  ]);
  const { rows: [config] } = await db.query('SELECT politica_salida, requiere_caducidad FROM michoks_ext.producto_config WHERE id_producto=$1', [id]);
  return decorate({
    ...row,
    categorias_detalle: categories.rows, proveedores_detalle: suppliers.rows, componentes_detalle: parts.rows, lotes: lots.rows,
    politica_origen: policy.origen, politica_categoria: policy.categoria,
    politica_propia: config?.politica_salida || null, requiere_caducidad_propia: config?.requiere_caducidad ?? null,
    armables: parts.rows.length ? Math.min(...parts.rows.map(part => part.alcanza_para)) : null,
  });
}

async function checkRelations(db, data) {
  const brand = await db.query('SELECT 1 FROM marca WHERE id_marca=$1', [data.id_marca]);
  if (!brand.rowCount) throw new HttpError(422, 'Revisa los campos marcados.', { id_marca: 'La marca seleccionada no existe.' });
  const size = await db.query('SELECT 1 FROM presentacion WHERE id_presentacion=$1', [data.id_presentacion]);
  if (!size.rowCount) throw new HttpError(422, 'Revisa los campos marcados.', { id_presentacion: 'La presentación seleccionada no existe.' });
  if (data.categorias.length) {
    const { rows } = await db.query('SELECT id_categoria::text FROM categoria WHERE id_categoria=ANY($1::bigint[]) AND nombre <> ALL($2::text[])', [data.categorias, occasions]);
    if (rows.length !== data.categorias.length) throw new HttpError(422, 'Revisa los campos marcados.', { categorias: 'Una categoría no existe.' });
  }
}

export async function save(id, data, actor) {
  return transaction(async db => {
    await checkRelations(db, data);
    let product;
    if (id) {
      const { rows: [row] } = await db.query(`UPDATE producto SET id_marca=$2,id_presentacion=$3,sku=$4,nombre=$5,descripcion=$6,precio_base=$7,activo=$8
        WHERE id_producto=$1 RETURNING id_producto::text`, [id, data.id_marca, data.id_presentacion, data.sku, data.nombre, data.descripcion, data.precio_base, data.activo]);
      if (!row) throw new HttpError(404, 'Producto no encontrado.');
      product = row.id_producto;
    } else {
      if (!data.sku) data.sku = await assignSku(db);
      const { rows: [row] } = await db.query(`INSERT INTO producto(id_marca,id_presentacion,sku,nombre,descripcion,precio_base,activo)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id_producto::text`, [data.id_marca, data.id_presentacion, data.sku, data.nombre, data.descripcion, data.precio_base, data.activo]);
      product = row.id_producto;
    }
    await db.query(`INSERT INTO michoks_ext.producto_config(id_producto,publicado,politica_salida,requiere_caducidad,tipo,modo_compuesto)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id_producto) DO UPDATE SET publicado=EXCLUDED.publicado,politica_salida=EXCLUDED.politica_salida,
      requiere_caducidad=EXCLUDED.requiere_caducidad,tipo=EXCLUDED.tipo,modo_compuesto=EXCLUDED.modo_compuesto,actualizado_en=now()`,
    [product, data.publicado, data.politica_salida, data.requiere_caducidad, data.tipo, data.modo_compuesto]);

    // Categorías del formulario; las ocasiones del catálogo se conservan.
    await db.query(`DELETE FROM producto_categoria x USING categoria c WHERE x.id_categoria=c.id_categoria AND x.id_producto=$1 AND c.nombre <> ALL($2::text[])`, [product, occasions]);
    for (const category of data.categorias) await db.query('INSERT INTO producto_categoria(id_producto,id_categoria) VALUES($1,$2) ON CONFLICT DO NOTHING', [product, category]);

    // Relación N:M con proveedores. Se puede quitar un vínculo; un proveedor desactivado ya vinculado se conserva.
    const { rows: current } = await db.query('SELECT id_proveedor::text FROM producto_proveedor WHERE id_producto=$1', [product]);
    const kept = new Set(current.map(r => r.id_proveedor));
    for (const supplier of data.proveedores) {
      const { rows: [row] } = await db.query('SELECT activo FROM proveedor WHERE id_proveedor=$1 FOR SHARE', [supplier.id_proveedor]);
      if (!row) throw new HttpError(422, 'Revisa los campos marcados.', { proveedores: 'Un proveedor seleccionado no existe.' });
      if (!row.activo && !kept.has(supplier.id_proveedor)) throw new HttpError(422, 'Revisa los campos marcados.', { proveedores: 'No puedes vincular un proveedor desactivado.' });
      let cost = supplier.costo;
      if (supplier.id_empaque) {
        const { rows: [pack] } = await db.query('SELECT unidades FROM michoks_ext.empaque WHERE id_empaque=$1', [supplier.id_empaque]);
        if (!pack) throw new HttpError(422, 'Revisa los campos marcados.', { proveedores: 'Un empaque seleccionado no existe.' });
        cost = (await db.query('SELECT ($1::numeric/$2)::numeric(16,2)::text AS c', [supplier.costo_empaque, pack.unidades])).rows[0].c;
      }
      const code = await supplierCode(db, supplier.id_proveedor, product, data.sku, supplier.codigo_proveedor);
      await db.query(`INSERT INTO producto_proveedor(id_proveedor,id_producto,costo,codigo_proveedor) VALUES($1,$2,$3,$4)
        ON CONFLICT(id_proveedor,id_producto) DO UPDATE SET costo=EXCLUDED.costo,codigo_proveedor=EXCLUDED.codigo_proveedor`,
      [supplier.id_proveedor, product, cost, code]);
      if (supplier.id_empaque) {
        await db.query(`INSERT INTO michoks_ext.producto_proveedor_empaque(id_proveedor,id_producto,id_empaque,costo_empaque) VALUES($1,$2,$3,$4)
          ON CONFLICT(id_proveedor,id_producto) DO UPDATE SET id_empaque=EXCLUDED.id_empaque,costo_empaque=EXCLUDED.costo_empaque,actualizado_en=now()`,
        [supplier.id_proveedor, product, supplier.id_empaque, supplier.costo_empaque]);
      } else {
        await db.query('DELETE FROM michoks_ext.producto_proveedor_empaque WHERE id_proveedor=$1 AND id_producto=$2', [supplier.id_proveedor, product]);
      }
    }
    await db.query('DELETE FROM producto_proveedor WHERE id_producto=$1 AND NOT (id_proveedor::text = ANY($2::text[]))', [product, data.proveedores.map(s => s.id_proveedor)]);

    // Componentes: deben ser productos simples existentes (evita ciclos).
    await db.query('DELETE FROM michoks_ext.producto_componente WHERE id_producto=$1', [product]);
    for (const part of data.componentes) {
      const { rows: [row] } = await db.query(`SELECT COALESCE(c.tipo,'simple') AS tipo FROM producto p
        LEFT JOIN michoks_ext.producto_config c ON c.id_producto=p.id_producto WHERE p.id_producto=$1`, [part.id_componente]);
      if (!row) throw new HttpError(422, 'Revisa los campos marcados.', { componentes: 'Un componente no existe.' });
      if (row.tipo !== 'simple' || part.id_componente === product) throw new HttpError(422, 'Revisa los campos marcados.', { componentes: 'Los componentes deben ser productos simples distintos del compuesto.' });
      await db.query('INSERT INTO michoks_ext.producto_componente(id_producto,id_componente,cantidad) VALUES($1,$2,$3)', [product, part.id_componente, part.cantidad]);
    }
    if (data.tipo === 'compuesto' && (await db.query('SELECT 1 FROM michoks_ext.producto_componente WHERE id_componente=$1 LIMIT 1', [product])).rowCount)
      throw new HttpError(422, 'Revisa los campos marcados.', { tipo: 'Este producto es componente de otra caja: debe seguir siendo simple.' });

    if (data.imagen) {
      await db.query(`INSERT INTO imagen_producto(id_producto,ruta,texto_alternativo,orden) VALUES($1,$2,$3,1)
        ON CONFLICT(id_producto,orden) DO UPDATE SET ruta=EXCLUDED.ruta,texto_alternativo=EXCLUDED.texto_alternativo`, [product, data.imagen, data.nombre.slice(0, 250)]);
    }

    if (!id && data.stock_inicial) {
      const { requiere_caducidad } = await policyOf(db, product);
      if (requiere_caducidad && !data.stock_inicial.lote?.fecha_caducidad)
        throw new HttpError(422, 'Revisa los campos marcados.', { 'stock_inicial.lote.fecha_caducidad': 'Este producto maneja caducidad: indica el lote y su fecha.' });
      const lot = data.stock_inicial.lote ? (await upsertLot(db, product, data.stock_inicial.lote)).id_lote : null;
      const stock = await ensureStock(db, product, data.stock_inicial.id_ubicacion, lot);
      await recordMovement(db, { id_existencia: stock.id_existencia, tipo: 'Stock inicial', signo: 1, cantidad: data.stock_inicial.cantidad,
        referencia: 'Stock inicial al crear producto', actor, documento_tipo: 'producto', documento_id: product, observacion: 'Registrado en el formulario del producto' });
    }
    await audit(db, { user: actor, action: id ? 'editar' : 'crear', entity: 'producto', id: product,
      detail: { sku: data.sku, proveedores: data.proveedores.map(s => s.id_proveedor), componentes: data.componentes.length } });
    return get(product, db);
  });
}

/** Elimina si no tiene historia; si tiene pedidos, compras, movimientos o es componente, lo desactiva. */
export async function remove(id, actor) {
  return transaction(async db => {
    const { rows: [product] } = await db.query('SELECT id_producto,nombre FROM producto WHERE id_producto=$1 FOR UPDATE', [id]);
    if (!product) throw new HttpError(404, 'Producto no encontrado.');
    const { rows: [deps] } = await db.query(`SELECT
      (SELECT count(*) FROM detalle_pedido WHERE id_producto=$1)::int AS pedidos,
      (SELECT count(*) FROM detalle_compra WHERE id_producto=$1)::int AS compras,
      (SELECT count(*) FROM movimiento_inventario m JOIN existencia e USING(id_existencia) JOIN producto_almacen q USING(id_producto_almacen) WHERE q.id_producto=$1)::int AS movimientos,
      (SELECT count(*) FROM michoks_ext.producto_componente WHERE id_componente=$1)::int AS cajas,
      (SELECT count(*) FROM resena WHERE id_producto=$1)::int AS resenas`, [id]);
    const history = Object.entries(deps).filter(([, n]) => n > 0);
    if (history.length) {
      await db.query('UPDATE producto SET activo=false WHERE id_producto=$1', [id]);
      await db.query(`INSERT INTO michoks_ext.producto_config(id_producto,publicado) VALUES($1,false)
        ON CONFLICT(id_producto) DO UPDATE SET publicado=false,actualizado_en=now()`, [id]);
      await audit(db, { user: actor, action: 'desactivar', entity: 'producto', id, detail: deps });
      return { accion: 'desactivado', dependencias: deps,
        mensaje: `${product.nombre} tiene historial (${history.map(([k, n]) => n + ' ' + k).join(', ')}). Se desactivó para conservarlo.` };
    }
    await db.query('DELETE FROM detalle_carrito WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM imagen_producto WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM producto_categoria WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM producto_proveedor WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM existencia e USING producto_almacen q WHERE q.id_producto_almacen=e.id_producto_almacen AND q.id_producto=$1', [id]);
    await db.query('DELETE FROM producto_almacen WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM lote WHERE id_producto=$1', [id]);
    await db.query('DELETE FROM producto WHERE id_producto=$1', [id]);
    await audit(db, { user: actor, action: 'eliminar', entity: 'producto', id, detail: { nombre: product.nombre } });
    return { accion: 'eliminado', mensaje: `${product.nombre} se eliminó porque no tenía historial.` };
  });
}

export async function reactivate(id, actor) {
  return transaction(async db => {
    const changed = await db.query('UPDATE producto SET activo=true WHERE id_producto=$1', [id]);
    if (!changed.rowCount) throw new HttpError(404, 'Producto no encontrado.');
    await audit(db, { user: actor, action: 'reactivar', entity: 'producto', id });
    return get(id, db);
  });
}

export { conflict };
