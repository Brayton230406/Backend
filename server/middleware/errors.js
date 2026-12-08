// Restricciones de base de datos traducidas al campo del formulario que las provoca.
const constraintFields={
  uq_producto_sku:['sku','Ya existe un producto con este código SKU.'],
  uq_proveedor_identificacion:['identificacion_fiscal','Ya existe un proveedor con esta identificación fiscal.'],
  uq_categoria_nombre:['nombre','Ya existe una categoría con este nombre.'],
  uq_marca_nombre:['nombre','Ya existe una marca con este nombre.'],
  ck_marca_pais:['pais_origen','Elige el país (código de 2 letras, ej. EC).'],
  uq_presentacion_definicion:['nombre','Ya existe una presentación igual (nombre, unidad, cantidad y empaque).'],
  uq_lote_producto_codigo:['codigo_lote','Este producto ya tiene un lote con ese código.'],
  uq_factura_numero:['numero','Ya existe una factura con ese número.'],
  uq_unidad_medida_nombre:['nombre','Ya existe una unidad con ese nombre.'],
  uq_unidad_medida_simbolo:['simbolo','Ya existe una unidad con ese símbolo.'],
};
export function errorHandler(error,req,res,_next) {
  const field=constraintFields[error.constraint];
  if (field && !error.fields) { error.fields={[field[0]]:field[1]}; }
  const databaseCause = error.original || error.parent;
  if (databaseCause?.code && !error.code) error.code = databaseCause.code;
  const prismaErrors={ P2002:[409,'Ya existe un registro con esos datos.'], P2003:[409,'La relación no existe o tiene dependencias.'], P2025:[404,'Registro no encontrado.'], P1001:[503,'Base de datos no disponible.'] };
  const databaseErrors={ '23505':[409,'Ya existe un registro con esos datos.'], '23503':[409,'La relación no existe o el registro tiene dependencias.'], '23514':[422,'Los datos incumplen una regla del esquema.'], '23502':[422,'Falta un campo obligatorio.'], '22P02':[422,'Tipo de dato inválido.'], '22003':[422,'Número fuera de rango.'], '22001':[422,'Texto demasiado largo.'], '22007':[422,'Fecha inválida.'], '40P01':[409,'Conflicto concurrente; vuelve a intentar.'], '40001':[409,'Conflicto concurrente; vuelve a intentar.'] };
  const known=databaseErrors[error.code] || prismaErrors[error.code];
  const unavailable=['ECONNREFUSED','ENOTFOUND','28P01','3D000','42P01','3F000'].includes(error.code) || /timeout|Connection terminated/.test(error.message);
  const status=error.type==='entity.parse.failed' ? 400 : known?.[0] || (unavailable ? 503 : (error.status>=400 && error.status<600 ? error.status : 500));
  const message=error.type==='entity.parse.failed' ? 'El cuerpo debe ser JSON válido.' : field?.[1] || known?.[1] || (unavailable ? 'Base de datos no disponible o esquema sin configurar. Revisa la conexión del servidor.' : status<500 ? error.message : 'No se pudo completar la operación.');
  if (status>=500) console.error(JSON.stringify({requestId:req.requestId,code:error.code,message:error.message}));
  res.status(status).json({status:'error',error:{message,requestId:req.requestId,...(status<500 && error.fields ? {fields:error.fields} : {})}});
}
