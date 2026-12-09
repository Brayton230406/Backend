// Cuántos proxies hay delante de la API. Medido en Render (09/12/2026) con /api/v1/salud/ip:
//   cliente → Cloudflare → proxy interno de Render (10.x) → proxy local (127.0.0.1) → API  = 3 saltos.
// Con 3, req.ip es la IP real del cliente; lo que el cliente escriba en X-Forwarded-For queda a la
// izquierda y se ignora, así que no puede falsificarla y el límite de intentos cuenta por persona.
// TRUST_PROXY=<número de saltos> o TRUST_PROXY=false lo sobrescribe.
export function trustProxySetting(env = process.env) {
  const value = env.TRUST_PROXY?.trim();
  if (value) {
    if (/^(false|0|no)$/i.test(value)) return false;
    if (/^\d+$/.test(value)) return Number(value);
    throw new Error('TRUST_PROXY debe ser un número de saltos o "false".');
  }
  return env.RENDER || env.NODE_ENV === 'production' ? 3 : false;
}
