// Cuántos proxies hay delante de la API. Render agrega la IP real del cliente al final de X-Forwarded-For
// (no borra lo que envía el cliente), así que se confía solo en el último salto: un cliente no puede
// falsificar su IP y el límite de intentos cuenta por persona, no por el proxy de Render.
// TRUST_PROXY=<número de saltos> o TRUST_PROXY=false lo sobrescribe.
export function trustProxySetting(env = process.env) {
  const value = env.TRUST_PROXY?.trim();
  if (value) {
    if (/^(false|0|no)$/i.test(value)) return false;
    if (/^\d+$/.test(value)) return Number(value);
    throw new Error('TRUST_PROXY debe ser un número de saltos o "false".');
  }
  return env.RENDER || env.NODE_ENV === 'production' ? 1 : false;
}
