import { scryptSync } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { items } from '../lib/http.js';
import { hashPassword,verifyPassword } from '../lib/password.js';
import { metadata } from '../models/admin.model.js';
import { trustProxySetting } from '../lib/proxy.js';
test('cantidades y productos duplicados se rechazan',()=>{
 for(const value of [[],[{id_producto:1,cantidad:0}],[{id_producto:1,cantidad:1.5}],[{id_producto:1,cantidad:1},{id_producto:'1',cantidad:2}]])assert.throws(()=>items(value));
 assert.deepEqual(items([{id_producto:2,cantidad:99}]),[{id_producto:'2',cantidad:99}]);
});
test('contraseñas con sal y verificación segura',async()=>{
 const hash=await hashPassword('Una-clave-larga-123');
 assert.match(hash, /^\$2[ab]\$/);
 assert.notEqual(hash,await hashPassword('Una-clave-larga-123'));
 assert.equal(await verifyPassword('Una-clave-larga-123',hash),true);
 assert.equal(await verifyPassword('incorrecta',hash),false);
 assert.equal(await verifyPassword('incorrecta','hash-invalido'),false);
});
test('68 tablas sin contraseñas ni tokens en metadatos públicos administrativos',()=>{
 const tables=metadata(); assert.equal(tables.length,68);
 assert.ok(tables.every(t=>t.primaryKey.length && !t.columns.some(c=>['password_hash','token_hash','token_invitado'].includes(c.name))));
});

test('verifica las cuentas existentes y conserva contraseñas largas sin truncarlas', async () => {
  const password = 'Anterior-valida-123', salt = 'ab'.repeat(16);
  const legacy = 'scrypt$' + salt + '$' + scryptSync(password, salt, 64).toString('hex');
  assert.equal(await verifyPassword(password, legacy), true);
  const prefix = 'á'.repeat(40);
  const hash = await hashPassword(prefix + 'A');
  assert.equal(await verifyPassword(prefix + 'A', hash), true);
  assert.equal(await verifyPassword(prefix + 'B', hash), false);
});

test('TRUST_PROXY: 3 saltos en Render (Cloudflare + proxy interno + local), configurable y nunca «true»',()=>{
 assert.equal(trustProxySetting({}),false);
 assert.equal(trustProxySetting({RENDER:'true'}),3);
 assert.equal(trustProxySetting({NODE_ENV:'production'}),3);
 assert.equal(trustProxySetting({RENDER:'true',TRUST_PROXY:'2'}),2);
 assert.equal(trustProxySetting({RENDER:'true',TRUST_PROXY:'false'}),false);
 assert.throws(()=>trustProxySetting({TRUST_PROXY:'true'}),/número de saltos/);
});
