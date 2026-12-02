import { repositoryFactory } from '../repositories/repository.factory.js';
const repository = repositoryFactory('order');
export const create = repository.create;
export const list = repository.list;
export const detail = repository.detail;
export const cancel = repository.cancel;

export const listAll = (limit, offset) => repositoryFactory('admin').list('pedido', limit, offset);

export const branches = repository.branches;

export const simulatePayment=repository.simulatePayment;
