import { PrismaClient } from '@prisma/client';

const url = new URL(process.env.DATABASE_URL || 'postgresql://localhost/');
if (!process.env.DATABASE_URL) {
  url.hostname = process.env.PGHOST || 'localhost';
  url.port = process.env.PGPORT || '5432';
  url.username = process.env.PGUSER || process.env.USER;
  url.password = process.env.PGPASSWORD || '';
  url.pathname = '/' + (process.env.PGDATABASE || url.username);
}
url.searchParams.set('schema', 'michoks');
export const prisma = new PrismaClient({ datasourceUrl: url.href });
