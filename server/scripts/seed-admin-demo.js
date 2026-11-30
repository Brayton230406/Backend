import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import schema from '../config/schema.json' with {type:'json'};
import { pool, transaction } from '../config/db.js';

// Escenarios académicos. Los usuarios de prueba no pueden iniciar sesión.
const hash = await bcrypt.hash(randomBytes(32).toString('hex'), 12);
try {
  await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(682028)');
    if ((await db.query("SELECT 1 FROM usuario WHERE nombre_usuario='demo_r2_01'")).rowCount) return;
    for (let index=1; index<=10; index++) {
      const n=String(index).padStart(2,'0'), demo='Demo R2 '+n, codigo='DEMO-R2-'+n;
      const correo='demo.r2.'+n+'@example.test', direccion='Calle de demostración '+n;
      const ids={}, covered=new Set();
      async function add(table, fields={}) {
        const model=schema[table];
        for (const col of model.columns) {
          if (col.required && !col.default && !(col.name in fields) && col.name in ids) fields[col.name]=ids[col.name];
        }
        const names=Object.keys(fields);
        const {rows:[row]}=await db.query('INSERT INTO '+table+' ('+names.join(',')+') VALUES ('+names.map((_,i)=>'$'+(i+1)).join(',')+') RETURNING *',Object.values(fields));
        if(model.primaryKey.length===1) ids[model.primaryKey[0]]=row[model.primaryKey[0]];
        covered.add(table);
      }
      await add('usuario',{nombre_usuario:'demo_r2_'+n,nombre:demo,correo,password_hash:hash,activo:true});
      await add('rol',{codigo_rol:'demo_r2_'+n,nombre:'Perfil '+demo});
      for(const role of ['cliente','empleado','administrador','demo_r2_'+n]) await add('usuario_rol',{codigo_rol:role});
      await add('cliente',{activo:false}); await add('empleado',{codigo_empleado:codigo,cargo:'Formación',activo:false}); await add('administrador',{activo:false});
      await add('verificacion_edad',{declaracion_mayoria:true,metodo:'simulacion'});
      await add('sesion',{inicio:'2025-01-01',expiracion:'2025-01-02',token_hash:randomBytes(32).toString('hex')});
      await add('preferencia',{id_usuario:ids.id_usuario}); await add('consentimiento',{tipo:'demo',version:'1',aceptado:true});
      await add('direccion',{direccion,ciudad:'Quito'});
      await add('unidad_medida',{nombre:'Unidad '+demo,simbolo:'dr'+n}); await add('presentacion',{nombre:'Botella '+demo,cantidad:1});
      await add('marca',{nombre:'Marca '+demo}); await add('categoria',{nombre:'Categoría '+demo});
      await add('producto',{sku:codigo,nombre:'Botella '+demo,precio_base:11,activo:false}); await add('producto_categoria');
      await add('imagen_producto',{ruta:'assets/michoks-logo.svg',texto_alternativo:demo}); await add('resena',{puntuacion:5});
      await add('almacen',{nombre:'Bodega '+demo,direccion}); await add('ubicacion',{codigo});
      await add('lote',{codigo_lote:'LTE-DEMO-'+n}); await add('producto_almacen'); await add('existencia',{id_lote:ids.id_lote,cantidad:0});
      await add('tipo_movimiento',{nombre:'Ingreso '+demo,signo:1}); await add('movimiento_inventario',{cantidad:10,referencia:codigo});
      await add('condicion_pago',{nombre:'Contado '+demo}); await add('proveedor',{razon_social:'Proveedor '+demo,identificacion_fiscal:codigo});
      await add('contacto_proveedor',{nombre:demo,correo}); await add('producto_proveedor',{costo:7});
      await add('compra',{estado:'recibida'}); await add('detalle_compra',{cantidad:10,costo_unitario:7}); await add('recepcion_compra'); await add('detalle_recepcion',{cantidad_recibida:10});
      await add('cupon',{codigo,tipo:'importe',valor:1,vigente_desde:'2025-01-01',vigente_hasta:'2025-12-31'});
      await add('estado_pedido',{nombre:'Entregado '+demo}); await add('pedido',{modalidad_entrega:'delivery',id_direccion:ids.id_direccion});
      await add('pedido_cupon',{monto_descuento:1}); await add('historial_pedido',{observacion:demo}); await add('detalle_pedido',{cantidad:1,precio_unitario:11});
      await add('reserva_inventario',{cantidad:1,activa:false}); await add('carrito',{id_cliente:ids.id_cliente,estado:'convertido'}); await add('detalle_carrito',{cantidad:1});
      await add('estado_pago',{nombre:'Aprobado '+demo,es_confirmado:true}); await add('metodo_pago',{nombre:'Efectivo '+demo});
      await add('pago',{importe:11.50}); await add('reembolso',{importe:1,motivo:'Ajuste '+demo});
      await add('estado_envio',{nombre:'Entregado '+demo,es_final:true,es_entregado:true}); await add('transportista',{nombre:demo}); await add('envio'); await add('historial_envio',{observacion:demo});
      const fiscal={tipo_identificacion:'demo',identificacion:codigo,razon_social:demo,direccion_fiscal:direccion};
      await add('datos_facturacion',fiscal); await add('estado_factura',{nombre:'Emitida '+demo});
      await add('factura',{numero:codigo,...Object.fromEntries(Object.entries(fiscal).filter(([k])=>!k.startsWith('id_cliente')).map(([k,v])=>[k+'_snapshot',v])),subtotal:11,descuento:1,impuesto:1.5,total:11.5});
      await add('detalle_factura',{cantidad:1,descripcion:demo,precio_unitario:11,descuento:1,base_imponible:10,impuesto:1.5,total_linea:11.5});
      await add('impuesto',{nombre:'IVA demo '+n,tasa:.15,vigente_desde:'2025-01-01',vigente_hasta:'2025-12-31'});
      await add('detalle_factura_impuesto',{base_imponible:10,tasa_aplicada:.15,importe:1.5}); await add('aplicacion_pago_factura',{importe_aplicado:10.5});
      await add('nota_credito',{numero:codigo,motivo:'Ajuste '+demo,total:1}); await add('detalle_nota_credito',{cantidad:1,importe:1});
      await add('zona_delivery',{nombre:demo,cobertura:'Zona de prueba '+n}); await add('tarifa_delivery',{importe:0,vigente_desde:'2025-01-01',vigente_hasta:'2025-12-31'});
      await add('repartidor',{nombre:demo,telefono:'0000000000'}); await add('vehiculo',{placa:'DEMO-'+n,tipo:'Moto'});
      await add('delivery',{direccion_entrega_snapshot:direccion,ciudad_snapshot:'Quito',ventana_inicio:'2025-05-01 09:00Z',ventana_fin:'2025-05-01 12:00Z',costo_acordado:0});
      await add('asignacion_delivery'); await add('intento_entrega',{resultado:'entregado'}); await add('evidencia_entrega',{tipo:'documento',receptor:demo,url_archivo:'https://example.test/demo/'+n});
      await db.query('UPDATE usuario SET activo=false WHERE id_usuario=$1',[ids.id_usuario]);
      if(covered.size!==Object.keys(schema).length) throw new Error('Cobertura incompleta');
    }
  });
  console.log('Escenarios de demostración disponibles en las 68 tablas.');
} finally { await pool.end(); }
