import { prisma } from '../orm/prisma.js';

try {
  for (const [nombre, es_anulado] of [['Pendiente', false], ['Anulado', true]]) {
    await prisma.estado_pedido.upsert({ where: { nombre }, update: {}, create: { nombre, es_anulado } });
  }
} finally {
  await prisma.$disconnect();
}
