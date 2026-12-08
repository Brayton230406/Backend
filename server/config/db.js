import pg from 'pg';
export const businessTimeZone = /^[A-Za-z_]+\/[A-Za-z_]+$/.test(process.env.BUSINESS_TZ || '') ? process.env.BUSINESS_TZ : 'America/Guayaquil';
/** Fecha AAAA-MM-DD de hoy en la zona horaria del negocio. */
export const businessToday = (offsetDays = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: businessTimeZone }).format(new Date(Date.now() + offsetDays * 86400000));
export const pool = new pg.Pool({
  ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: true } : false,
  max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
  // La fecha de negocio (caducidad, fecha efectiva) se evalúa en la zona horaria de la tienda.
  options: `-c search_path=michoks,public -c TimeZone=${businessTimeZone}`,
});
pool.on('error', error => console.error('PostgreSQL:', error.code || error.message));
export async function transaction(work) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
