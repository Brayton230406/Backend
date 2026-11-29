import { createHash, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './http.js';
import bcrypt from 'bcryptjs';
// Prehashing long UTF-8 passwords preserves every byte beyond bcrypt's 72-byte limit.
const longInput = password => createHash('sha384').update(password).digest('base64');
const scrypt = promisify(scryptCallback);
export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) throw new HttpError(422, 'La contraseña debe tener entre 10 y 128 caracteres.');
  if (Buffer.byteLength(password) > 72) return 'bcrypt-sha384:' + await bcrypt.hash(longInput(password), 12);
  return bcrypt.hash(password, 12);
}
export async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || password.length > 128) return false;
  if (typeof hash !== 'string') return false;
  if (hash.startsWith('bcrypt-sha384:')) return bcrypt.compare(longInput(password), hash.slice(14));
  if (/^\$2[ab]\$/.test(hash)) return Buffer.byteLength(password) <= 72 && bcrypt.compare(password, hash);
  const [algorithm, salt, digest] = hash.split('$');
  if (algorithm !== 'scrypt' || !/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{128}$/.test(digest)) return false;
  return timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(await scrypt(password, salt, 64)));
}
