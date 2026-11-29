import { prisma } from '../orm/prisma.js';

export const checkConnection = () => prisma.producto.findFirst({ select: { id_producto: true } });
