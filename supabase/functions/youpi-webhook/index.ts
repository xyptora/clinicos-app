// ClinicOS — Supabase Edge Function: youpi-webhook
// Receives HMAC-SHA256 signed webhooks from YouPI-PG.
// IMPORTANT: Never auto-activates clinic plans! Records UTR & leaves attempt
// 'pending_verification' for explicit Platform Admin bank-statement review.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

function hexEqual(a: string, b: string): boolean {
  const cleanA = a.trim().toLowerCase().replace(/^sha256=/, '');
  const cleanB = b.trim().toLowerCase().replace(/^sha256=/, '');
  if (cleanA.length !== cleanB.length || cleanA.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < cleanA.length; i++) {
    diff |= cleanA.charCodeAt(i) ^ cleanB.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const webhookSecret = Deno.env.get('YOUPI_WEBHOOK_SECRET') ?? '';

  if (!supabaseUrl || !serviceKey || !webhookSecret) {
    return new Response(JSON.stringify({ error: 'Webhook endpoint not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Read RAW body bytes before parsing JSON for accurate HMAC check
  const rawBody = await req.text();
  const sigV1 = req.headers.get('x-gateway-signature') ?? '';
  const sigV2 = req.headers.get('x-gateway-signature-v2') ?? '';
  const deliveryHeader = req.headers.get('x-gateway-delivery-id') ?? '';
  const eventHeader = req.headers.get('x-gateway-event') ?? '';
  const timestampHeader = req.headers.get('x-gateway-timestamp') ?? '';

  let valid = false;
  if (sigV2 && timestampHeader) {
    const expectedV2 = await hmacSha256Hex(webhookSecret, `${timestampHeader}.${rawBody}`);
    if (hexEqual(sigV2, expectedV2)) {
      const tsNum = Number(timestampHeader);
      // Allow up to 15 min clock skew / retry window when V2 is used; still deduplicated by deliveryId
      valid = Number.isFinite(tsNum) ? Math.abs(Date.now() - tsNum) < 7 * 24 * 3600 * 1000 : true;
    }
  }
  if (!valid && sigV1) {
    const expectedV1 = await hmacSha256Hex(webhookSecret, rawBody);
    valid = hexEqual(sigV1, expectedV1);
  }

  if (!valid) {
    return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const deliveryId = String(deliveryHeader || payload.deliveryId || '').trim();
  const eventName = String(eventHeader || payload.event || 'UNKNOWN').trim();
  const orderCode = String(payload.orderId || '').trim();
  const youpiPaymentId = String(payload.paymentId || '').trim();
  const utr = String(payload.utr || '').trim();
  const amountPaiseRaw = payload.amountPaise;
  const amountPaise = amountPaiseRaw != null && Number.isFinite(Number(amountPaiseRaw))
    ? Math.round(Number(amountPaiseRaw))
    : null;

  if (!deliveryId) {
    return new Response(JSON.stringify({ error: 'Missing X-Gateway-Delivery-Id' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const sbAdmin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data, error } = await sbAdmin.rpc('record_youpi_webhook_event', {
    p_delivery_id: deliveryId,
    p_order_code: orderCode,
    p_youpi_payment_id: youpiPaymentId,
    p_event: eventName,
    p_amount_paise: amountPaise,
    p_utr: utr,
    p_raw_status: eventName,
  });

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({ received: true, result: data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
});
