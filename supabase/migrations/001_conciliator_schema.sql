-- =============================================================================
-- WHATSAPP + GEMINI B2B CONCILIATOR — SUPABASE / POSTGRESQL SCHEMA & RPCs
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.webhook_idempotency_logs (
  message_id        TEXT        PRIMARY KEY,
  tenant_id         UUID        NOT NULL,
  sender_phone      TEXT        NOT NULL,
  event_type        TEXT        NOT NULL,
  raw_payload       JSONB       NOT NULL DEFAULT '{}'::JSONB,
  processed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.payment_reconciliations (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL,
  message_id          TEXT          NOT NULL UNIQUE REFERENCES public.webhook_idempotency_logs(message_id),
  customer_identifier TEXT          NOT NULL,
  reference_number    TEXT          NOT NULL,
  amount              DECIMAL(12,2) NOT NULL CHECK (amount > 0),
  currency            VARCHAR(5)    NOT NULL CHECK (currency IN ('USD', 'VES', 'EUR')),
  origin_bank         TEXT          NOT NULL,
  receipt_storage_url TEXT          NULL,
  status              VARCHAR(20)   NOT NULL DEFAULT 'PENDING_REVIEW'
                      CHECK (status IN ('PENDING_REVIEW', 'VERIFIED', 'REJECTED')),
  extraction_engine   VARCHAR(30)   NOT NULL,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_reconciliations_tenant
  ON public.payment_reconciliations (tenant_id, status);

CREATE TABLE IF NOT EXISTS public.noc_incident_tickets (
  id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID        NOT NULL,
  message_id              TEXT        NOT NULL UNIQUE REFERENCES public.webhook_idempotency_logs(message_id),
  subscriber_id           TEXT        NOT NULL,
  category                VARCHAR(40) NOT NULL,
  severity                VARCHAR(15) NOT NULL,
  coordinates_or_address  TEXT        NOT NULL,
  structured_summary      TEXT        NOT NULL,
  requires_field_dispatch BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_noc_incident_tickets_tenant
  ON public.noc_incident_tickets (tenant_id, severity);

-- -----------------------------------------------------------------------------
-- Row-Level Security (tenant isolation via JWT app_metadata.tenant_id)
-- -----------------------------------------------------------------------------
ALTER TABLE public.webhook_idempotency_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_reconciliations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.noc_incident_tickets     ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant_select_idempotency"
  ON public.webhook_idempotency_logs FOR SELECT TO authenticated
  USING (tenant_id = (SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::UUID));

CREATE POLICY "tenant_select_payments"
  ON public.payment_reconciliations FOR SELECT TO authenticated
  USING (tenant_id = (SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::UUID));

CREATE POLICY "tenant_select_incidents"
  ON public.noc_incident_tickets FOR SELECT TO authenticated
  USING (tenant_id = (SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::UUID));

-- -----------------------------------------------------------------------------
-- Atomic SECURITY DEFINER RPCs (service_role only, pinned search_path)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_payment_reconciliation(
  p_tenant_id           UUID,
  p_message_id          TEXT,
  p_sender_phone        TEXT,
  p_customer_identifier TEXT,
  p_reference_number    TEXT,
  p_amount              DECIMAL(12,2),
  p_currency            VARCHAR(5),
  p_origin_bank         TEXT,
  p_extraction_engine   VARCHAR(30),
  p_raw_payload         JSONB DEFAULT '{}'::JSONB
)
RETURNS TABLE(inserted BOOLEAN, reconciliation_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec_id UUID;
BEGIN
  INSERT INTO public.webhook_idempotency_logs (message_id, tenant_id, sender_phone, event_type, raw_payload)
  VALUES (p_message_id, p_tenant_id, p_sender_phone, 'PAYMENT_REPORT', p_raw_payload)
  ON CONFLICT (message_id) DO NOTHING;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, NULL::UUID;
    RETURN;
  END IF;

  INSERT INTO public.payment_reconciliations (
    tenant_id, message_id, customer_identifier, reference_number,
    amount, currency, origin_bank, extraction_engine
  )
  VALUES (
    p_tenant_id, p_message_id, p_customer_identifier, p_reference_number,
    p_amount, p_currency, p_origin_bank, p_extraction_engine
  )
  RETURNING id INTO v_rec_id;

  RETURN QUERY SELECT TRUE, v_rec_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_payment_reconciliation(UUID, TEXT, TEXT, TEXT, TEXT, DECIMAL, VARCHAR, TEXT, VARCHAR, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_payment_reconciliation(UUID, TEXT, TEXT, TEXT, TEXT, DECIMAL, VARCHAR, TEXT, VARCHAR, JSONB) TO service_role;
