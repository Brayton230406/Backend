import schema from '../config/schema.json' with {type:'json'};
import { recordCount } from './operations.repository.js';
import { id } from '../lib/http.js';
import { transaction } from '../config/db.js';
import { prisma } from '../orm/prisma.js';
import { HttpError } from '../lib/http.js';
// Nombres SQL siempre tomados de la lista cerrada del esquema adjunto.
const quote = value => '"'+value+'"';
const hidden = new Set(['password_hash','token_hash','token_invitado']);
// Registros operativos y contables emitidos: se consultan aquí y se modifican solo con operaciones trazables
// (ajuste compensatorio, anulación con nota de crédito, revocación de sesión).
const readonly = new Set(['sesion','movimiento_inventario','existencia','reserva_inventario','factura','detalle_factura',
  'detalle_factura_impuesto','nota_credito','detalle_nota_credito','aplicacion_pago_factura','pago','reembolso','historial_pedido']);
const readonlyReason = {
  sesion:'Las sesiones se gestionan mediante autenticación o la acción Revocar sesión.',
  movimiento_inventario:'El Kardex no se edita: registra un ajuste o una corrección compensatoria.',
  existencia:'Las existencias cambian solo con compras, ajustes, armado o despachos.',
  reserva_inventario:'Las reservas se crean y liberan con los pedidos.',
};
export function metadata() {
  return Object.entries(schema).map(([name,t])=>({name,...t,columns:t.columns.filter(c=>!hidden.has(c.name)),readonly:readonly.has(name)}));
}
function table(name) { const t=schema[name]; if (!Object.hasOwn(schema,name)) throw new HttpError(404,'Tabla desconocida.'); return t; }
function columns(t) { return t.columns.filter(c=>!hidden.has(c.name)).map(c=>quote(c.name)).join(','); }
export async function list(name,limit,offset) {
  const t=table(name);
  const attributes=t.columns.filter(c=>!hidden.has(c.name)).map(c=>c.name);
  const model=prisma[name];
  if (!model) throw new HttpError(500,'El modelo Prisma no está disponible.');
  const select=Object.fromEntries(attributes.map(key=>[key,true]));
  const [rows,total]=await prisma.$transaction([
    model.findMany({select, orderBy:t.primaryKey.map(key=>({[key]:'asc'})), take:limit, skip:offset}),
    model.count(),
  ]);
  return { rows:JSON.parse(JSON.stringify(rows, (_key,value)=>typeof value==='bigint' ? value.toString() : value)), total };
}
export async function get(name,key) {
  const t=table(name);
  if (!key || typeof key !== 'object' || Array.isArray(key) || Object.keys(key).some(field=>!t.primaryKey.includes(field))) throw new HttpError(422,'Clave inválida.');
  const where={};
  for (const field of t.primaryKey) {
    if (typeof key[field] !== 'string' || !key[field].trim()) throw new HttpError(422,`Falta clave ${field}.`);
    const type=t.columns.find(column=>column.name===field).type;
    if (type==='BIGINT') { try { where[field]=BigInt(key[field]); } catch { throw new HttpError(422,`Clave ${field} inválida.`); } }
    else if (type==='INTEGER' || type==='SMALLINT') { const n=Number(key[field]); if (!Number.isSafeInteger(n)) throw new HttpError(422,`Clave ${field} inválida.`); where[field]=n; }
    else where[field]=key[field];
  }
  const select=Object.fromEntries(t.columns.filter(c=>!hidden.has(c.name)).map(c=>[c.name,true]));
  const row=await prisma[name].findFirst({where,select});
  if (!row) throw new HttpError(404,'Registro no encontrado.');
  return JSON.parse(JSON.stringify(row,(_key,value)=>typeof value==='bigint' ? value.toString() : value));
}
export async function write(name,operation,key,input) {
  const t=table(name);
  if (readonly.has(name)) throw new HttpError(403,readonlyReason[name] || 'Los registros contables emitidos se corrigen con su flujo de anulación.');
  if (name==='usuario' && operation==='create') throw new HttpError(422,'Crea usuarios mediante el registro para generar su contraseña.');
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new HttpError(422,'Objeto de datos inválido.');
  let supplier;
  if (name === 'producto' && Object.hasOwn(input,'id_proveedor')) {
    const {id_proveedor,costo_proveedor,...fields} = input;
    if (!/^\d{1,14}(\.\d{1,2})?$/.test(String(costo_proveedor))) throw new HttpError(422,'Revisa el costo por botella del proveedor.');
    supplier = {id:id(id_proveedor),costo:costo_proveedor};
    input = fields;
  }
  let initialStock;
  if(name==='producto' && operation==='create'){
    const {stock_inicial,id_ubicacion,...product}=input;
    if(!['string','number'].includes(typeof stock_inicial) || !/^\d{1,11}$/.test(String(stock_inicial))) throw new HttpError(422,'Indica el stock inicial en botellas enteras, desde cero.');
    initialStock={cantidad:Number(stock_inicial),id_ubicacion:Number(stock_inicial)>0?id(id_ubicacion):null};
    input=product;
  }
  const allowed=t.columns.filter(c=>!hidden.has(c.name) && !c.generated && (operation==='create' || !t.primaryKey.includes(c.name))).map(c=>c.name);
  if (Object.keys(input).some(c=>!allowed.includes(c))) throw new HttpError(422,'Campo desconocido, protegido o generado.');
  const fields=Object.keys(input);
  if (operation!=='delete' && operation!=='replace' && !fields.length) throw new HttpError(422,'Introduce campos para guardar.');
  // Longitud y formato por columna antes de llegar a la base, con el error junto al campo del formulario.
  const fieldErrors={};
  for (const c of t.columns) {
    const value=input[c.name];
    if (typeof value!=='string') continue;
    const size=/^(?:VAR)?CHAR\((\d+)\)$/i.exec(c.type)?.[1];
    if (size && value.length>Number(size)) fieldErrors[c.name]=c.name==='pais_origen' ? 'Elige el país (código de 2 letras, ej. EC).' : `Máximo ${size} caracteres.`;
  }
  if (Object.keys(fieldErrors).length) throw new HttpError(422,'Revisa los campos marcados.',fieldErrors);
  const where=t.primaryKey.map((c,i)=>`${quote(c)}=$${i+1}`).join(' AND ');
  const keys=operation==='create' ? [] : t.primaryKey.map(c=>{if (key?.[c]==null) throw new HttpError(422,`Falta clave ${c}.`); return key[c];});
  return transaction(async db=>{
    if (name==='producto' && operation==='delete') await db.query('DELETE FROM producto_proveedor WHERE id_producto=$1',keys);
    let result;
    if (operation==='create') result=await db.query(`INSERT INTO ${quote(name)} (${fields.map(quote).join(',')}) VALUES (${fields.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING ${columns(t)}`,fields.map(c=>input[c]));
    else if (operation==='replace') {
      const writable=t.columns.filter(c=>allowed.includes(c.name));
      if (!writable.length) throw new HttpError(422,'Esta tabla no tiene campos reemplazables.');
      const values=[];
      const assignments=writable.map(column=>{
        if (!Object.hasOwn(input,column.name)) return `${quote(column.name)}=DEFAULT`;
        values.push(input[column.name]);
        return `${quote(column.name)}=$${keys.length+values.length}`;
      });
      result=await db.query(`UPDATE ${quote(name)} SET ${assignments.join(',')} WHERE ${where} RETURNING ${columns(t)}`,[...keys,...values]);
    }
    else if (operation==='update') result=await db.query(`UPDATE ${quote(name)} SET ${fields.map((c,i)=>`${quote(c)}=$${keys.length+i+1}`).join(',')} WHERE ${where} RETURNING ${columns(t)}`,[...keys,...fields.map(c=>input[c])]);
    else result=await db.query(`DELETE FROM ${quote(name)} WHERE ${where} RETURNING ${columns(t)}`,keys);
    if (!result.rowCount) throw new HttpError(404,'Registro no encontrado.');
    if (supplier) {
      const active = await db.query('SELECT 1 FROM proveedor WHERE id_proveedor=$1 AND activo FOR SHARE',[supplier.id]);
      if (!active.rowCount) throw new HttpError(422,'Selecciona un proveedor activo.');
      await db.query(`INSERT INTO producto_proveedor(id_producto,id_proveedor,costo) VALUES($1,$2,$3)
        ON CONFLICT (id_producto,id_proveedor) DO UPDATE SET costo=EXCLUDED.costo`,[result.rows[0].id_producto,supplier.id,supplier.costo]);
    }
    if(initialStock?.cantidad>0) await recordCount(db,{...initialStock,id_producto:result.rows[0].id_producto,referencia:'Stock inicial al crear producto',initial:true});
    return result.rows[0];
  });
}
