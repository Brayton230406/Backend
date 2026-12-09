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
api.get('/salud/ip', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'success', data: { ip: req.ip } }));
api.use(products);
api.use(auth);
api.use(orders);
api.use(admin);
export default api;
