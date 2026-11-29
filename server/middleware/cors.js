import cors from 'cors';

const configured = process.env.CORS_ORIGIN || process.env.CLIENT_ORIGIN || 'https://brayton230406.github.io';
const url = new URL(configured);
if (!['http:', 'https:'].includes(url.protocol) || url.origin !== configured || configured.includes('*')) {
  throw new Error('CORS_ORIGIN debe ser el origen exacto del frontend.');
}
export const apiCors = cors({
  origin: (origin, callback) => callback(null, origin === configured),
  exposedHeaders: ['X-Correlation-ID'],
});
