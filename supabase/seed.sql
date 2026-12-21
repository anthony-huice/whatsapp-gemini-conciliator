-- =============================================================================
-- DEMO SEED DATA (100% FICTITIOUS — ZERO REAL PII)
-- =============================================================================

INSERT INTO public.webhook_idempotency_logs (message_id, tenant_id, sender_phone, event_type, raw_payload)
VALUES
  ('wamid.DEMO_SEED_001', '11111111-1111-1111-1111-111111111111', '584120001122', 'PAYMENT_RECONCILED', '{"demo": true}'::JSONB),
  ('wamid.DEMO_SEED_002', '11111111-1111-1111-1111-111111111111', '584240005566', 'INCIDENT_TRIAGED', '{"demo": true}'::JSONB)
ON CONFLICT (message_id) DO NOTHING;
