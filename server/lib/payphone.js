import { HttpError } from './http.js';

export async function paymentLink(order, invoice, shipping) {
  const token = process.env.PAYPHONE_TOKEN;
  const storeId = process.env.PAYPHONE_STORE_ID;
  if (!token || !storeId) throw new HttpError(503, 'El comercio aún no ha activado los pagos en línea.');
  const cents = value => Math.round(Number(value) * 100);
  const response = await fetch('https://pay.payphonetodoesposible.com/api/Links', {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify({storeId, currency:'USD', clientTransactionId:'M'+BigInt(order).toString(36),
      reference:'Pedido MICHOKS '+order, oneTime:true, isAmountEditable:false,
      amount:cents(invoice.total)+shipping, amountWithTax:cents(invoice.subtotal),
      tax:cents(invoice.impuesto), service:shipping})
  });
  if (!response.ok) throw new HttpError(502,'PayPhone no pudo preparar el pago. Intenta nuevamente.');
  const raw = (await response.text()).trim();
  const url = new URL(raw.startsWith('"') ? JSON.parse(raw) : raw);
  if (url.protocol !== 'https:') throw new HttpError(502,'Enlace de pago inválido.');
  return url.href;
}
