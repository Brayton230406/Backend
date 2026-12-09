// Reglas del formulario de productos. El panel Vue aplica las mismas antes de enviar;
// el servidor las vuelve a aplicar y la base de datos conserva las restricciones finales.
import { HttpError } from './http.js';

const idPattern = /^[1-9]\d{0,18}$/;
const money = /^\d{1,14}(\.\d{1,2})?$/;
const skuPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{2,59}$/;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const todayIn = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.BUSINESS_TZ || 'America/Guayaquil' }).format(new Date());

function textValue(value, max, { required = false, min = 0 } = {}) {
  if (value == null || value === '') return required ? { error: 'Completa este campo.' } : { value: null };
  if (typeof value !== 'string') return { error: 'Escribe un texto.' };
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return { error: 'Contiene caracteres no permitidos.' };
  if (!trimmed && required) return { error: 'Completa este campo.' };
  if ([...trimmed].length < min) return { error: `Escribe al menos ${min} caracteres.` };
  if ([...trimmed].length > max) return { error: `Máximo ${max} caracteres.` };
  return { value: trimmed || null };
}

/** Valida y normaliza un producto. Lanza HttpError 422 con el error de cada campo. */
export function validateProduct(body, { creating = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const errors = {};
  const out = {};
  const set = (name, result) => { if (result.error) errors[name] = result.error; else out[name] = result.value; };

  set('nombre', textValue(b.nombre, 180, { required: true, min: 3 }));
  // Al crear, el SKU puede venir vacío: el servidor asigna el siguiente de la secuencia (MCH-0001, MCH-0002…).
  const sku = textValue(b.sku, 60, { required: !creating });
  if (sku.value && !skuPattern.test(sku.value)) errors.sku = 'Usa de 3 a 60 letras, números, puntos o guiones, sin espacios.';
  else set('sku', sku.value ? { value: sku.value.toUpperCase() } : sku);
  set('descripcion', textValue(b.descripcion, 1000));
  for (const [name, label] of [['id_marca', 'la marca'], ['id_presentacion', 'la presentación']]) {
    if (!idPattern.test(String(b[name] ?? ''))) errors[name] = `Selecciona ${label}.`;
    else out[name] = String(b[name]);
  }
  const price = String(b.precio_base ?? '').trim().replace(',', '.');
  if (!money.test(price)) errors.precio_base = 'Ingresa el precio en USD con hasta dos decimales.';
  else if (Number(price) > 999999.99) errors.precio_base = 'El precio supera el máximo permitido.';
  else out.precio_base = price;
  out.activo = b.activo !== false;
  out.publicado = b.publicado !== false;
  if (out.publicado && out.precio_base !== undefined && Number(out.precio_base) <= 0)
    errors.precio_base = 'Para mostrarlo en la tienda, el precio debe ser mayor que cero.';

  const categories = b.categorias ?? [];
  if (!Array.isArray(categories) || categories.length > 10 || categories.some(v => !idPattern.test(String(v))))
    errors.categorias = 'Selecciona hasta 10 categorías válidas.';
  else if (new Set(categories.map(String)).size !== categories.length) errors.categorias = 'Hay categorías repetidas.';
  else out.categorias = categories.map(String);

  const suppliers = b.proveedores ?? [];
  if (!Array.isArray(suppliers) || suppliers.length > 20) errors.proveedores = 'Selecciona hasta 20 proveedores.';
  else {
    const seen = new Set();
    out.proveedores = [];
    suppliers.forEach((row, index) => {
      const supplier = String(row?.id_proveedor ?? '');
      if (!idPattern.test(supplier)) errors[`proveedores.${index}.id_proveedor`] = 'Selecciona el proveedor.';
      else if (seen.has(supplier)) errors[`proveedores.${index}.id_proveedor`] = 'Este proveedor ya está en la lista.';
      // Lo habitual: empaque en que lo vende el proveedor + precio de ese empaque; el costo por botella lo calcula el servidor.
      const pack = row?.id_empaque == null || row.id_empaque === '' ? null : String(row.id_empaque);
      const entry = { id_proveedor: supplier, id_empaque: null, costo_empaque: null, costo: null };
      if (pack !== null) {
        const packCost = String(row?.costo_empaque ?? '').trim().replace(',', '.');
        if (!idPattern.test(pack)) errors[`proveedores.${index}.id_empaque`] = 'Elige el empaque.';
        if (!money.test(packCost)) errors[`proveedores.${index}.costo_empaque`] = 'Ingresa el precio del empaque en USD con hasta dos decimales.';
        Object.assign(entry, { id_empaque: pack, costo_empaque: packCost });
      } else {
        const cost = String(row?.costo ?? '').trim().replace(',', '.');
        if (!money.test(cost)) errors[`proveedores.${index}.costo`] = 'Ingresa el costo en USD con hasta dos decimales.';
        entry.costo = cost;
      }
      const code = textValue(row?.codigo_proveedor, 80);
      if (code.error) errors[`proveedores.${index}.codigo_proveedor`] = code.error;
      seen.add(supplier);
      out.proveedores.push({ ...entry, codigo_proveedor: code.value ?? null });
    });
  }

  if (b.politica_salida == null || b.politica_salida === '') out.politica_salida = null;
  else if (['FEFO', 'FIFO'].includes(b.politica_salida)) out.politica_salida = b.politica_salida;
  else errors.politica_salida = 'Elige FEFO, FIFO o “según la categoría”.';
  if (b.requiere_caducidad == null || b.requiere_caducidad === '') out.requiere_caducidad = null;
  else if (typeof b.requiere_caducidad === 'boolean') out.requiere_caducidad = b.requiere_caducidad;
  else errors.requiere_caducidad = 'Indica si el producto maneja fecha de caducidad.';

  out.tipo = b.tipo === 'compuesto' ? 'compuesto' : 'simple';
  if (b.tipo && !['simple', 'compuesto'].includes(b.tipo)) errors.tipo = 'Tipo de producto inválido.';
  out.modo_compuesto = null;
  out.componentes = [];
  if (out.tipo === 'compuesto') {
    if (!['stock_propio', 'armar_al_vender'].includes(b.modo_compuesto)) errors.modo_compuesto = 'Indica cómo se obtiene el producto compuesto.';
    else out.modo_compuesto = b.modo_compuesto;
    const parts = b.componentes;
    if (!Array.isArray(parts) || !parts.length || parts.length > 20) errors.componentes = 'Agrega entre 1 y 20 componentes.';
    else {
      const seen = new Set();
      parts.forEach((row, index) => {
        const part = String(row?.id_componente ?? '');
        if (!idPattern.test(part)) errors[`componentes.${index}.id_componente`] = 'Selecciona el componente.';
        else if (seen.has(part)) errors[`componentes.${index}.id_componente`] = 'Componente repetido: suma las cantidades en una sola línea.';
        const qty = Number(row?.cantidad);
        if (!Number.isInteger(qty) || qty < 1 || qty > 1000) errors[`componentes.${index}.cantidad`] = 'Indica unidades enteras entre 1 y 1000.';
        seen.add(part);
        out.componentes.push({ id_componente: part, cantidad: qty });
      });
    }
  }

  const image = textValue(b.imagen, 500);
  if (image.value && !/^(https:\/\/|assets\/)[^\s<>"']+$/.test(image.value)) errors.imagen = 'Usa una ruta assets/… o una dirección https://.';
  else set('imagen', image);

  if (creating && b.stock_inicial != null && b.stock_inicial !== '') {
    const s = b.stock_inicial;
    const qty = Number(s?.cantidad);
    if (!Number.isInteger(qty) || qty < 0 || qty > 99999999) errors['stock_inicial.cantidad'] = 'Indica unidades enteras desde cero.';
    else if (qty > 0) {
      if (!idPattern.test(String(s.id_ubicacion ?? ''))) errors['stock_inicial.id_ubicacion'] = 'Selecciona dónde se guarda el stock.';
      let lote = null;
      if (s.lote && (s.lote.codigo_lote || s.lote.fecha_caducidad)) {
        const code = textValue(s.lote.codigo_lote, 80, { required: true });
        if (code.error) errors['stock_inicial.lote.codigo_lote'] = code.error;
        if (s.lote.fecha_caducidad && !isoDate.test(s.lote.fecha_caducidad)) errors['stock_inicial.lote.fecha_caducidad'] = 'Elige una fecha válida.';
        else if (s.lote.fecha_caducidad && s.lote.fecha_caducidad <= todayIn())
          errors['stock_inicial.lote.fecha_caducidad'] = 'La caducidad debe ser posterior a hoy.';
        lote = { codigo_lote: code.value, fecha_caducidad: s.lote.fecha_caducidad || null };
      }
      out.stock_inicial = { cantidad: qty, id_ubicacion: String(s.id_ubicacion), lote };
    }
  }
  if (Object.keys(errors).length) throw new HttpError(422, 'Revisa los campos marcados.', errors);
  return out;
}
