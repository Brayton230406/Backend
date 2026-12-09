import { app } from './app.js';
import { settleSimulatedPayments } from './repositories/order.repository.js';
import { pool, transaction } from './config/db.js';
import { prisma } from './orm/prisma.js';
await transaction(db => settleSimulatedPayments(db));
const server=app.listen(Number(process.env.PORT || 5050),process.env.HOST || '127.0.0.1',()=>console.log(`MICHOKS MVC: http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 5050}`));
async function shutdown(){server.close(async()=>{await Promise.all([pool.end(),prisma.$disconnect()]);process.exit(0);});}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
