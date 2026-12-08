// Transiciones permitidas de pedidos y facturas, parametrizadas en michoks_ext.transicion_estado.
import { HttpError } from '../lib/http.js';

export async function allowedActions(db, entity, from, roles) {
  const { rows } = await db.query(`SELECT destino, accion, requiere_motivo FROM michoks_ext.transicion_estado
    WHERE entidad=$1 AND origen=$2 AND roles && $3::text[] ORDER BY destino='Anulado' OR destino='Anulada', accion`, [entity, from, roles]);
  return rows;
}

export async function assertTransition(db, entity, from, to, roles, reason) {
  const { rows: [rule] } = await db.query(`SELECT * FROM michoks_ext.transicion_estado
    WHERE entidad=$1 AND origen=$2 AND destino=$3`, [entity, from, to]);
  const label = entity === 'pedido' ? 'El pedido' : 'La factura';
  if (!rule) throw new HttpError(409, `${label} está en estado ${from} y no puede pasar a ${to}.`);
  if (!rule.roles.some(role => roles.includes(role))) throw new HttpError(403, `Tu perfil no puede ${rule.accion.toLowerCase()} en este estado.`);
  if (rule.requiere_motivo && (typeof reason !== 'string' || reason.trim().length < 5))
    throw new HttpError(422, 'Indica el motivo (mínimo 5 caracteres).');
  return rule;
}
