// ClinicOS — Supabase Edge Function: youpi-create-session
// Creates a MANUAL_UPI payment session on a self-hosted YouPI-PG server.
// Keeps YOUPI_MERCHANT_API_KEY strictly server-side (never exposed to browsers).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function generateOrderCode() {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  const ymd = ist.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  return `COS-${ymd}-${rand}`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const youpiUrl = (Deno.env.get('YOUPI_API_URL') ?? '').replace(/\/+$/, '');
  const merchantId = Deno.env.get('YOUPI_MERCHANT_ID') ?? '';
  const merchantKey = Deno.env.get('YOUPI_MERCHANT_API_KEY') ?? '';
  const returnUrl = Deno.env.get('CLINICOS_RETURN_URL') ?? '';

  if (!supabaseUrl || !serviceKey) {
    return json(500, { error: 'Supabase environment not configured' });
  }

  // If YouPI-PG server secrets are not configured yet, tell the UI so it can fall back cleanly to Direct UPI QR
  if (!youpiUrl || !merchantId || !merchantKey) {
    return json(503, {
      code: 'YOUPI_NOT_CONFIGURED',
      error: 'YouPI-PG server secrets are not set on this Supabase project yet. Use Direct UPI QR or configure YOUPI_API_URL / YOUPI_MERCHANT_ID / YOUPI_MERCHANT_API_KEY.',
    });
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return json(401, { error: 'Authentication required' });
  }

  const sbAdmin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const sbUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY') ?? serviceKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });

  const { data: userData, error: userErr } = await sbUser.auth.getUser();
  if (userErr || !userData?.user) return json(401, { error: 'Invalid session' });

  let body: { clinicId?: string; planId?: string; billingCycle?: string };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'Invalid JSON body' });
  }

  const clinicId = String(body.clinicId || '').trim();
  const planId = String(body.planId || '').trim();
  const billingCycle = body.billingCycle === 'annual' ? 'annual' : 'monthly';
  if (!clinicId || !planId) return json(400, { error: 'clinicId and planId are required' });

  // Verify caller is an active Owner of this clinic
  const { data: member } = await sbAdmin
    .from('clinic_members')
    .select('role, active')
    .eq('clinic_id', clinicId)
    .eq('user_id', userData.user.id)
    .maybeSingle();

  if (!member || !member.active || member.role !== 'owner') {
    return json(403, { error: 'Only the clinic owner can start subscription payments' });
  }

  // Always compute price server-side from public.plans
  const { data: plan, error: planErr } = await sbAdmin
    .from('plans')
    .select('id, name, price_inr')
    .eq('id', planId)
    .maybeSingle();
  if (planErr || !plan || Number(plan.price_inr) <= 0) {
    return json(400, { error: 'Invalid plan' });
  }

  const { data: cfg } = await sbAdmin
    .from('platform_payment_settings')
    .select('annual_multiplier')
    .eq('id', 1)
    .maybeSingle();

  const multiplier = Number(cfg?.annual_multiplier || 10);
  const amountInr = billingCycle === 'annual' ? Number(plan.price_inr) * multiplier : Number(plan.price_inr);
  const periodDays = billingCycle === 'annual' ? 365 : 30;
  const orderCode = generateOrderCode();
  const idempotencyKey = `clinicos_${clinicId}_${planId}_${billingCycle}_${crypto.randomUUID()}`;

  const payload = {
    orderId: orderCode,
    amount: amountInr.toFixed(2),
    currency: 'INR',
    method: 'MANUAL_UPI',
    returnUrl: returnUrl || undefined,
    metadata: {
      source: 'clinicos_saas',
      clinicId,
      planId,
      billingCycle,
    },
  };

  let youpiRes: Response;
  let youpiData: Record<string, unknown> = {};
  try {
    youpiRes = await fetch(`${youpiUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Merchant-Id': merchantId,
        'X-Merchant-Key': merchantKey,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    youpiData = await youpiRes.json().catch(() => ({}));
  } catch (err) {
    return json(502, {
      code: 'YOUPI_UNREACHABLE',
      error: `Could not reach YouPI-PG server: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (!youpiRes.ok || !youpiData.checkoutUrl) {
    return json(502, {
      code: 'YOUPI_ERROR',
      error: String(youpiData.error || `YouPI-PG returned HTTP ${youpiRes.status}`),
    });
  }

  const youpiPaymentId = String(youpiData.paymentId || '');
  const checkoutUrl = String(youpiData.checkoutUrl || '');

  const { data: attempt, error: insErr } = await sbAdmin
    .from('subscription_payment_attempts')
    .insert({
      clinic_id: clinicId,
      requested_by: userData.user.id,
      plan_id: plan.id,
      billing_cycle: billingCycle,
      amount_inr: amountInr,
      amount_paise: amountInr * 100,
      period_days: periodDays,
      provider: 'youpi_pg',
      status: 'initiated',
      idempotency_key: idempotencyKey,
      order_code: orderCode,
      youpi_payment_id: youpiPaymentId || null,
      youpi_checkout_url: checkoutUrl,
    })
    .select('id, order_code, plan_id, billing_cycle, amount_inr, period_days, status, provider, youpi_payment_id, youpi_checkout_url')
    .single();

  if (insErr) {
    return json(500, { error: insErr.message });
  }

  return json(201, {
    attempt: { ...attempt, plan_name: plan.name },
    checkoutUrl,
  });
});
