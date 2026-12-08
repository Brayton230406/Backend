// Diagnóstico de publicación: por qué un producto aparece o no en la tienda y qué falta para venderlo.
export function catalogStatus(p) {
  const conditions = [
    { codigo: 'INACTIVO', ok: p.activo, bloquea: 'visible', mensaje: 'El producto está desactivado.', accion: 'Edita el producto y marca “Producto activo”.' },
    { codigo: 'NO_PUBLICADO', ok: p.publicado, bloquea: 'visible', mensaje: 'Está oculto de la tienda por decisión del administrador.', accion: 'Edita el producto y activa “Mostrar en la tienda”.' },
    { codigo: 'SIN_PRECIO', ok: Number(p.precio_base) > 0, bloquea: 'visible', mensaje: 'No tiene precio de venta.', accion: 'Ingresa un precio mayor que cero.' },
    { codigo: 'PRESENTACION_INCOMPLETA', ok: Boolean(p.presentacion) && Number(p.presentacion_cantidad) > 0, bloquea: 'visible', mensaje: 'La presentación está incompleta.', accion: 'Elige una presentación con unidad y contenido.' },
    { codigo: 'SIN_COMPONENTES', ok: p.tipo !== 'compuesto' || Number(p.componentes) > 0, bloquea: 'visible', mensaje: 'Es un producto compuesto sin componentes.', accion: 'Agrega los productos que forman la caja.' },
    { codigo: 'COMPONENTE_INACTIVO', ok: !Number(p.componentes_inactivos), bloquea: 'compra', mensaje: 'Un componente está desactivado.', accion: 'Reactiva el componente o reemplázalo.' },
    { codigo: 'SIN_STOCK', ok: Number(p.disponible) >= 1, bloquea: 'compra',
      mensaje: Number(p.vencido) > 0 && Number(p.existencia) - Number(p.vencido) <= 0 ? 'Todo su stock está vencido.'
        : Number(p.reservado) > 0 && Number(p.disponible) < 1 ? 'Todo su stock está reservado por pedidos.'
        : p.modo_compuesto === 'armar_al_vender' ? 'No alcanzan los componentes para armar una unidad.' : 'No tiene unidades disponibles.',
      accion: p.modo_compuesto === 'armar_al_vender' ? 'Registra existencias del componente faltante.'
        : p.modo_compuesto === 'stock_propio' ? 'Arma unidades desde Inventario o registra la compra de cajas listas.'
        : 'Registra una compra recibida o un conteo físico en Inventario.' },
  ];
  const warnings = [
    { codigo: 'LOTE_VENCIDO', ok: !(Number(p.vencido) > 0), mensaje: `${Number(p.vencido) || 0} unidades vencidas siguen en bodega.`, accion: 'Da de baja el lote con un ajuste por Caducidad.' },
    { codigo: 'SIN_LOTE', ok: !(p.requiere_caducidad && Number(p.sin_lote) > 0), mensaje: 'Hay stock sin lote en un producto con caducidad.', accion: 'Registra un conteo por lote para que FEFO pueda priorizarlo.' },
    { codigo: 'SIN_CATEGORIA', ok: Number(p.categorias_count ?? (p.categorias || []).length) > 0, mensaje: 'Sin categoría: aparece como “Otros”.', accion: 'Asigna al menos una categoría.' },
    { codigo: 'SIN_PROVEEDOR', ok: Number(p.proveedores_count ?? (p.proveedores || []).length) > 0, mensaje: 'Sin proveedor asociado.', accion: 'Selecciona el proveedor y su costo.' },
  ];
  const visible = conditions.filter(c => c.bloquea === 'visible').every(c => c.ok);
  const comprable = visible && conditions.every(c => c.ok);
  const faltantes = conditions.filter(c => !c.ok).map(({ ok: _ok, ...rest }) => rest);
  const alertas = warnings.filter(w => !w.ok).map(({ ok: _ok, ...rest }) => rest);
  const etiqueta = !p.activo ? 'Inactivo' : !visible ? 'Oculto' : comprable ? 'En venta' : 'Agotado';
  return { visible, comprable, etiqueta, faltantes, alertas };
}
