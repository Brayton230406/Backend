import cors from 'cors';

// Lista explícita de orígenes autorizados separados por comas (sin comodines).
const configured = (process.env.CORS_ORIGIN || process.env.CLIENT_ORIGIN || 'https://brayton230406.github.io')
  .split(',').map(value => value.trim()).filter(Boolean);
for (const origin of configured) {
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || origin.includes('*')) {
    throw new Error('CORS_ORIGIN debe contener orígenes exactos del frontend separados por comas.');
  }
}
export const allowedOrigins = Object.freeze([...configured]);
export const apiCors = cors({
  origin: (origin, callback) => callback(null, Boolean(origin) && allowedOrigins.includes(origin)),
  exposedHeaders: ['X-Correlation-ID'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'Idempotency-Key'],
  maxAge: 600,
});
