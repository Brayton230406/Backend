// Opciones de selectores, catálogos configurables, proveedores y resumen del panel.
import { pool, transaction } from '../config/db.js';
import { HttpError } from '../lib/http.js';
import { occasionCategories } from '../models/catalog-occasions.js';
import { audit } from './inventory.core.js';

const occasions = Object.values(occasionCategories);

// Cada selector devuelve {value,label,activo}: los inactivos solo se muestran si ya estaban elegidos.
const optionQueries = {
  marcas: `SELECT id_marca::text AS value, nombre AS label, TRUE AS activo FROM marca ORDER BY nombre`,
  presentaciones: `SELECT p.id_presentacion::text AS value,
      p.nombre || ' · ' || trim(to_char(p.cantidad,'FM999999990.###')) || ' ' || u.simbolo || CASE WHEN p.unidades_pack>1 THEN ' · pack de '||p.unidades_pack ELSE '' END AS label,
      TRUE AS activo, p.unidades_pack, u.simbolo FROM presentacion p JOIN unidad_medida u USING(id_unidad_medida) ORDER BY p.nombre, p.cantidad`,
  categorias: `SELECT c.id_categoria::text AS value, c.nombre AS label, TRUE AS activo, cc.politica_salida, COALESCE(cc.requiere_caducidad,false) AS requiere_caducidad
      FROM categoria c LEFT JOIN michoks_ext.categoria_config cc USING(id_categoria) WHERE c.nombre <> ALL($1::text[]) ORDER BY c.nombre`,
  proveedores: `SELECT id_proveedor::text AS value, razon_social || ' · ' || identificacion_fiscal AS label, activo FROM proveedor ORDER BY razon_social`,
  unidades: `SELECT id_unidad_medida::text AS value, nombre || ' (' || simbolo || ')' AS label, TRUE AS activo FROM unidad_medida ORDER BY nombre`,
  ubicaciones: `SELECT u.id_ubicacion::text AS value, a.nombre || ' · ' || u.codigo AS label, TRUE AS activo FROM ubicacion u JOIN almacen a USING(id_almacen) ORDER BY a.nombre, u.codigo`,
  almacenes: `SELECT id_almacen::text AS value, nombre AS label, TRUE AS activo FROM almacen ORDER BY nombre`,
  motivos: `SELECT id_motivo_ajuste::text AS value, nombre AS label, activo, codigo, signo, requiere_lote_vencido FROM michoks_ext.motivo_ajuste
      WHERE codigo NOT IN ('CORRECCION','ARMADO') ORDER BY nombre`,
  empaques: `SELECT id_empaque::text AS value, nombre || ' (' || unidades || ' u.)' AS label, activo, unidades FROM michoks_ext.empaque ORDER BY unidades`,
  politicas: `SELECT codigo AS value, codigo || ' · ' || nombre AS label, TRUE AS activo, descripcion FROM michoks_ext.politica_inventario ORDER BY codigo`,
  condiciones_pago: `SELECT id_condicion_pago::text AS value, nombre || CASE WHEN dias_credito>0 THEN ' · '||dias_credito||' días' ELSE '' END AS label, TRUE AS activo FROM condicion_pago ORDER BY nombre`,
  metodos_pago: `SELECT id_metodo_pago::text AS value, nombre AS label, activo FROM metodo_pago ORDER BY nombre`,
  transportistas: `SELECT id_transportista::text AS value, nombre AS label, activo FROM transportista ORDER BY nombre`,
  tipos_movimiento: `SELECT nombre AS value, nombre AS label, TRUE AS activo, signo FROM tipo_movimiento ORDER BY nombre`,
  productos: `SELECT p.id_producto::text AS value, p.nombre || ' · ' || pr.nombre || ' · ' || p.sku AS label, p.activo,
      COALESCE(c.tipo,'simple') AS tipo, c.modo_compuesto
      FROM producto p JOIN presentacion pr USING(id_presentacion) LEFT JOIN michoks_ext.producto_config c ON c.id_producto=p.id_producto ORDER BY p.nombre`,
  productos_simples: `SELECT p.id_producto::text AS value, p.nombre || ' · ' || pr.nombre || ' · ' || p.sku AS label, p.activo
      FROM producto p JOIN presentacion pr USING(id_presentacion) LEFT JOIN michoks_ext.producto_config c ON c.id_producto=p.id_producto
      WHERE COALESCE(c.tipo,'simple')='simple' ORDER BY p.nombre`,
};

export async function options(name) {
  const sql = optionQueries[name];
  if (!sql) throw new HttpError(404, 'Catálogo de opciones desconocido.');
  return (await pool.query(sql, sql.includes('$1') ? [occasions] : [])).rows;
}
export const optionNames = Object.keys(optionQueries);

export async function suppliers({ q, estado, limit, offset }) {
  const params = [q ? '%' + q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%' : null, estado || null];
  const base = `SELECT p.id_proveedor::text, p.razon_social, p.identificacion_fiscal, p.activo, p.id_condicion_pago::text, c.nombre AS condicion_pago,
      (SELECT count(*) FROM producto_proveedor x WHERE x.id_proveedor=p.id_proveedor)::int AS productos,
      (SELECT count(*) FROM compra x WHERE x.id_proveedor=p.id_proveedor)::int AS compras,
      COALESCE((SELECT json_agg(json_build_object('id_contacto_proveedor',k.id_contacto_proveedor::text,'nombre',k.nombre,'telefono',k.telefono,'correo',k.correo) ORDER BY k.nombre)
        FROM contacto_proveedor k WHERE k.id_proveedor=p.id_proveedor),'[]') AS contactos
    FROM proveedor p JOIN condicion_pago c USING(id_condicion_pago)
    WHERE ($1::text IS NULL OR lower(p.razon_social||' '||p.identificacion_fiscal) LIKE $1 ESCAPE '\\')
      AND ($2::text IS NULL OR ($2='activos' AND p.activo) OR ($2='inactivos' AND NOT p.activo))`;
  const { rows } = await pool.query(`${base} ORDER BY p.razon_social LIMIT $3 OFFSET $4`, [...params, limit, offset]);
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM (${base}) x`, params);
  return { rows, total };
}

/** Elimina un proveedor sin historia; con productos o compras lo desactiva y conserva el histórico. */
export async function removeSupplier(id, actor) {
  return transaction(async db => {
    const { rows: [row] } = await db.query(`SELECT razon_social,
        (SELECT count(*) FROM producto_proveedor WHERE id_proveedor=$1)::int AS productos,
        (SELECT count(*) FROM compra WHERE id_proveedor=$1)::int AS compras
      FROM proveedor WHERE id_proveedor=$1 FOR UPDATE`, [id]);
    if (!row) throw new HttpError(404, 'Proveedor no encontrado.');
    if (row.productos || row.compras) {
      await db.query('UPDATE proveedor SET activo=false WHERE id_proveedor=$1', [id]);
      await audit(db, { user: actor, action: 'desactivar', entity: 'proveedor', id, detail: row });
      return { accion: 'desactivado', mensaje: `${row.razon_social} tiene ${row.productos} productos y ${row.compras} compras: se desactivó para conservar el historial.` };
    }
    await db.query('DELETE FROM contacto_proveedor WHERE id_proveedor=$1', [id]);
    await db.query('DELETE FROM proveedor WHERE id_proveedor=$1', [id]);
    await audit(db, { user: actor, action: 'eliminar', entity: 'proveedor', id, detail: { razon_social: row.razon_social } });
    return { accion: 'eliminado', mensaje: `${row.razon_social} se eliminó.` };
  });
}

// Catálogos configurables propios del RDA 3 (fuera de las 68 tablas).
const configTables = {
  motivo_ajuste: { key: 'id_motivo_ajuste', columns: { codigo: 'code', nombre: 'text80', signo: 'sign', requiere_lote_vencido: 'bool', activo: 'bool' } },
  empaque: { key: 'id_empaque', columns: { nombre: 'text60', unidades: 'units', activo: 'bool' } },
  categoria_config: { key: 'id_categoria', columns: { id_categoria: 'id', politica_salida: 'policy', requiere_caducidad: 'bool' }, upsert: true },
};

function configValue(type, value, name) {
  const fail = message => { throw new HttpError(422, 'Revisa los campos marcados.', { [name]: message }); };
  switch (type) {
    case 'code': if (typeof value !== 'string' || !/^[A-Z_]{3,30}$/.test(value)) fail('Usa de 3 a 30 letras mayúsculas o guiones bajos.'); return value;
    case 'text80': case 'text60': {
      const max = Number(type.slice(4));
      if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(`Texto obligatorio de hasta ${max} caracteres.`); return value.trim();
    }
    case 'sign': if (![-1, 0, 1].includes(Number(value))) fail('Elige salida, entrada o según conteo.'); return Number(value);
    case 'bool': if (typeof value !== 'boolean') fail('Valor inválido.'); return value;
    case 'units': if (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 10000) fail('Indica entre 1 y 10000 unidades.'); return Number(value);
    case 'id': if (!/^[1-9]\d{0,18}$/.test(String(value))) fail('Selecciona un registro.'); return String(value);
    case 'policy': if (value === null || value === '') return null; if (!['FEFO', 'FIFO'].includes(value)) fail('Elige FEFO o FIFO.'); return value;
    default: fail('Campo desconocido.');
  }
}

export async function configList(table) {
  const def = configTables[table];
  if (!def) throw new HttpError(404, 'Configuración desconocida.');
  if (table === 'categoria_config') return (await pool.query(`SELECT c.id_categoria::text, c.nombre AS categoria, cc.politica_salida, COALESCE(cc.requiere_caducidad,false) AS requiere_caducidad,
      (SELECT count(*) FROM producto_categoria x WHERE x.id_categoria=c.id_categoria)::int AS productos
    FROM categoria c LEFT JOIN michoks_ext.categoria_config cc USING(id_categoria) WHERE c.nombre <> ALL($1::text[]) ORDER BY c.nombre`, [occasions])).rows;
  return (await pool.query(`SELECT * FROM michoks_ext.${table} ORDER BY 1`)).rows;
}

export async function configSave(table, key, body, actor) {
  const def = configTables[table];
  if (!def) throw new HttpError(404, 'Configuración desconocida.');
  const values = {};
  for (const [name, type] of Object.entries(def.columns)) {
    if (Object.hasOwn(body || {}, name)) values[name] = configValue(type, body[name], name);
    else if (!key && !def.upsert && type !== 'bool') throw new HttpError(422, 'Revisa los campos marcados.', { [name]: 'Completa este campo.' });
  }
  if (Object.keys(body || {}).some(name => !def.columns[name])) throw new HttpError(422, 'Campo desconocido.');
  const names = Object.keys(values);
  if (!names.length) throw new HttpError(422, 'No hay cambios para guardar.');
  return transaction(async db => {
    let row;
    if (def.upsert) {
      ({ rows: [row] } = await db.query(`INSERT INTO michoks_ext.${table}(${names.join(',')}) VALUES(${names.map((_, i) => '$' + (i + 1)).join(',')})
        ON CONFLICT(${def.key}) DO UPDATE SET ${names.filter(n => n !== def.key).map(n => `${n}=EXCLUDED.${n}`).join(',')} RETURNING *`, Object.values(values)));
    } else if (key) {
      ({ rows: [row] } = await db.query(`UPDATE michoks_ext.${table} SET ${names.map((n, i) => `${n}=$${i + 2}`).join(',')} WHERE ${def.key}=$1 RETURNING *`, [key, ...Object.values(values)]));
      if (!row) throw new HttpError(404, 'Registro no encontrado.');
    } else {
      ({ rows: [row] } = await db.query(`INSERT INTO michoks_ext.${table}(${names.join(',')}) VALUES(${names.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`, Object.values(values)));
    }
    await audit(db, { user: actor, action: key ? 'editar' : 'guardar', entity: table, id: row[def.key], detail: values });
    return row;
  });
}

export async function revokeSession(id, actor) {
  return transaction(async db => {
    const changed = await db.query('UPDATE sesion SET revocada_en=now() WHERE id_sesion=$1 AND revocada_en IS NULL RETURNING id_usuario', [id]);
    if (!changed.rowCount) throw new HttpError(404, 'Sesión no encontrada o ya revocada.');
    await audit(db, { user: actor, action: 'revocar_sesion', entity: 'sesion', id });
    return { id_sesion: String(id), revocada: true };
  });
}

export async function dashboard() {
  const { rows: [row] } = await pool.query(`SELECT
    (SELECT count(*) FROM producto p WHERE michoks_ext.visible_en_tienda(p.id_producto) AND michoks_ext.disponible(p.id_producto)>=1)::int AS en_venta,
    (SELECT count(*) FROM producto p WHERE michoks_ext.visible_en_tienda(p.id_producto) AND michoks_ext.disponible(p.id_producto)<1)::int AS agotados,
    (SELECT count(*) FROM producto p WHERE p.activo AND NOT michoks_ext.visible_en_tienda(p.id_producto))::int AS ocultos,
    (SELECT count(*) FROM producto WHERE NOT activo)::int AS inactivos,
    (SELECT count(DISTINCT e.id_lote) FROM existencia e JOIN lote l USING(id_lote) WHERE e.cantidad>0 AND l.fecha_caducidad<CURRENT_DATE)::int AS lotes_vencidos,
    (SELECT count(DISTINCT e.id_lote) FROM existencia e JOIN lote l USING(id_lote) WHERE e.cantidad>0 AND l.fecha_caducidad BETWEEN CURRENT_DATE AND CURRENT_DATE+30)::int AS lotes_por_vencer,
    (SELECT count(*) FROM pedido p JOIN estado_pedido s USING(id_estado_pedido) WHERE s.nombre IN ('Pendiente','Pagado'))::int AS pedidos_por_atender,
    (SELECT count(*) FROM factura f JOIN estado_factura e USING(id_estado_factura) WHERE NOT e.es_anulado)::int AS facturas_vigentes`);
  return row;
}

/** Compras con nombres de negocio y cantidades recibidas/pendientes por línea (para recibir órdenes y ver el costo en el Kardex). */
export async function purchases({ estado, q, limit, offset }) {
  const params = [estado || null, q ? '%' + q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%' : null];
  const base = `SELECT c.id_compra::text, c.fecha, c.estado, pv.razon_social AS proveedor, pv.identificacion_fiscal,
      COALESCE((SELECT sum(round(d.cantidad*d.costo_unitario,2)) FROM detalle_compra d WHERE d.id_compra=c.id_compra),0)::text AS total,
      COALESCE((SELECT json_agg(json_build_object('id_detalle_compra',d.id_detalle_compra::text,'id_producto',d.id_producto::text,'producto',p.nombre,'sku',p.sku,
          'cantidad',d.cantidad::float8,'costo_unitario',d.costo_unitario::text,
          'recibido',COALESCE((SELECT sum(r.cantidad_recibida) FROM detalle_recepcion r WHERE r.id_detalle_compra=d.id_detalle_compra),0)::float8,
          'requiere_caducidad',michoks_ext.requiere_caducidad(d.id_producto)) ORDER BY d.id_detalle_compra)
        FROM detalle_compra d JOIN producto p USING(id_producto) WHERE d.id_compra=c.id_compra),'[]') AS lineas
    FROM compra c JOIN proveedor pv USING(id_proveedor)
    WHERE ($1::text IS NULL OR c.estado=$1) AND ($2::text IS NULL OR lower(pv.razon_social||' '||c.id_compra) LIKE $2 ESCAPE '\\')`;
  const { rows } = await pool.query(`${base} ORDER BY c.id_compra DESC LIMIT $3 OFFSET $4`, [...params, limit, offset]);
  const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM (${base}) x`, params);
  return { rows, total };
}
