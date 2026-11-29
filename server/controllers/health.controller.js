import { checkConnection } from '../models/health.model.js';
import { ok } from '../lib/http.js';

export async function health(req, res) {
  await checkConnection();
  ok(res, { database: 'ok', architecture: 'MVC' });
}
