import { health } from '../controllers/health.controller.js';
import { Router } from 'express';
import products from './products.routes.js';
import auth from './auth.routes.js';
import orders from './orders.routes.js';
import admin from './admin.routes.js';
import { ok } from '../lib/http.js';
const api = Router();
api.get('/', (_req,res) => ok(res, {
  nombre: 'MICHOKS API', version: 'v1',
  rutas: { salud: '/api/v1/salud', productos: '/api/v1/productos', categorias: '/api/v1/productos/categorias', sesion: '/api/v1/auth/me', pedidos: '/api/v1/pedidos', administracion: '/api/v1/admin/esquema' },
}));
api.get('/salud', health);
// Devuelve al cliente su propia IP tal como la ve la API: sirve para comprobar TRUST_PROXY en el despliegue.
// También devuelve la cadena X-Forwarded-For de esa misma petición (sus saltos por los proxies), para medir cuántos hay.
api.get('/salud/ip', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok', data: { ip: req.ip, cadena: (req.get('x-forwarded-for') || '').split(',').map(v => v.trim()).filter(Boolean), socket: req.socket.remoteAddress } }));
api.use(products);
api.use(auth);
api.use(orders);
api.use(admin);
export default api;
