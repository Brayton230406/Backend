import { repositoryFactory } from '../repositories/repository.factory.js';
const repository = repositoryFactory('product');
export const list = repository.list;
export const get = repository.get;

export const categories = repository.categories;

const admin = repositoryFactory('admin');
export const create = data => admin.write('producto', 'create', null, data);
export const replace = (id_producto, data) => admin.write('producto', 'replace', { id_producto }, data);
export const remove = id_producto => admin.write('producto', 'delete', { id_producto }, {});
