import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  computeWhatsAppSignature,
  InvalidWebhookSignatureError,
  verifyWhatsAppSignature,
  WhatsAppWebhookProcessor,
} from "../src/webhookHandler.js";
import {
  extractAddress,
  extractPaymentFallbackJS,
  extractPaymentReport,
  triageTechnicalIncident,
} from "../src/conciliatorEngine.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("WhatsApp + Gemini B2B Conciliator & NOC Triage Suite", () => {
  it("extracts labeled payment reports with strict Zod validation", () => {
    const res = extractPaymentFallbackJS(
      "Cedula: V-18992011 Ref: 994827162 Monto: 45.00 USD Banco: Banesco",
      "584120001122",
      "2026-10-22"
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.customerIdentifier, "V-18992011");
      assert.equal(res.data.referenceNumber, "994827162");
      assert.equal(res.data.amount, 45.0);
      assert.equal(res.data.currency, "USD");
      assert.equal(res.data.originBank, "Banesco");
      assert.equal(res.data.extractionEngine, "heuristic-fallback");
    }
  });

  it("extracts unstructured positional payment tokens when labels are omitted", () => {
    const res = extractPaymentFallbackJS(
      "25901823 778192031 1380.50 BS mercantil",
      "584140003344",
      "2026-10-22"
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.customerIdentifier, "25901823");
      assert.equal(res.data.referenceNumber, "778192031");
      assert.equal(res.data.amount, 1380.5);
      assert.equal(res.data.currency, "VES");
      assert.equal(res.data.originBank, "Mercantil");
    }
  });

  it("routes non-payment greetings to NEEDS_MANUAL_REVIEW instead of fabricating $1.00 USD", async () => {
    const processor = new WhatsAppWebhookProcessor();
    const res = await processor.processIncomingWebhook({
      messageId: "wamid.TEST_GREETING_001",
      fromPhone: "584120001122",
      timestamp: "2026-10-22T12:00:00Z",
      type: "text",
      textBody: "Hola buenos dias",
    });

    assert.equal(res.status, "NEEDS_MANUAL_REVIEW");
    if (res.status === "NEEDS_MANUAL_REVIEW") {
      assert.ok(res.review.missingFields.includes("amount"));
      assert.ok(res.review.missingFields.includes("referenceNumber"));
    }
  });

  it("does NOT trigger OPTICAL_LOS on Spanish article 'los' and preserves full addresses", () => {
    const triage = triageTechnicalIncident(
      "Contrato: 88391 Sector: Centro Av. Miranda. El internet esta lento todos los dias en la noche.",
      "584160007788"
    );

    assert.equal(triage.category, "HIGH_LATENCY");
    assert.equal(triage.severity, "MEDIUM");
    assert.equal(triage.requiresFieldDispatch, false);
    assert.equal(triage.coordinatesOrAddress, "Centro Av. Miranda");
    assert.equal(
      extractAddress("Abonado: 109482 Sector: Urb. Las Palmas Calle 4. Tengo luz roja."),
      "Urb. Las Palmas Calle 4"
    );
  });

  it("classifies genuine OPTICAL_LOS incidents as CRITICAL with field dispatch", () => {
    const triage = triageTechnicalIncident(
      "Abonado: 449102 Sector: Urb. Los Pinos. Tengo luz roja en el equipo ONU.",
      "584240005566",
      "falla_luz_roja"
    );

    assert.equal(triage.category, "OPTICAL_LOS");
    assert.equal(triage.severity, "CRITICAL");
    assert.equal(triage.requiresFieldDispatch, true);
    assert.equal(triage.subscriberId, "449102");
    assert.equal(triage.coordinatesOrAddress, "Urb. Los Pinos");
  });

  it("verifies Meta X-Hub-Signature-256 HMAC using timing-safe comparison", async () => {
    const secret = "test-meta-secret";
    const envelope = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "WABA_1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                messages: [
                  {
                    id: "wamid.HMAC_TEST_01",
                    from: "584120001122",
                    timestamp: "1761128100",
                    type: "text",
                    text: {
                      body: "Cedula: V-20112233 Ref: 123456789 Monto: 30 USD Banco: Zelle",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const rawBody = JSON.stringify(envelope);
    const validSig = computeWhatsAppSignature(rawBody, secret);

    assert.equal(verifyWhatsAppSignature(rawBody, validSig, secret), true);
    assert.equal(verifyWhatsAppSignature(rawBody, "sha256=" + "0".repeat(64), secret), false);
    assert.equal(verifyWhatsAppSignature(rawBody, undefined, secret), false);

    const processor = new WhatsAppWebhookProcessor();
    await assert.rejects(
      () => processor.processSignedMetaWebhook(rawBody, "sha256=invalid", secret),
      InvalidWebhookSignatureError
    );

    const results = await processor.processSignedMetaWebhook(rawBody, validSig, secret);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "PAYMENT_RECONCILED");
  });

  it("sends Gemini API key via x-goog-api-key header (never query string) with AbortSignal", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let hasSignal = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      hasSignal = Boolean(init?.signal);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      isPaymentReport: true,
                      customerIdentifier: "V-19823411",
                      referenceNumber: "0094827162",
                      amount: 35,
                      currency: "USD",
                      originBank: "Mercantil",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await extractPaymentReport(
      "Pago cliente V-19823411 ref 0094827162 por 35 USD Mercantil",
      "584120001122",
      { apiKey: "secret-test-key", timeoutMs: 2500, referenceDateIso: "2026-10-22" }
    );

    assert.equal(capturedUrl.includes("key="), false);
    assert.equal(capturedHeaders["x-goog-api-key"], "secret-test-key");
    assert.equal(hasSignal, true);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.extractionEngine, "gemini-2.0-flash");
      assert.equal(res.data.amount, 35);
    }
  });

  it("falls back cleanly to rule-based parser on Gemini HTTP 429, timeout, and malformed JSON", async () => {
    const sample = "Cedula: V-18992011 Ref: 994827162 Monto: 45.00 USD Banco: Banesco";

    // Case 1: HTTP 429 rate limit
    globalThis.fetch = (async () => new Response("Too Many Requests", { status: 429 })) as typeof fetch;
    const rateLimited = await extractPaymentReport(sample, "584120001122", { apiKey: "k" });
    assert.equal(rateLimited.ok, true);
    assert.equal(rateLimited.fallbackReason, "GEMINI_HTTP_429");

    // Case 2: Timeout / AbortError
    globalThis.fetch = (async () => {
      const err = new Error("Aborted");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch;
    const timedOut = await extractPaymentReport(sample, "584120001122", { apiKey: "k" });
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.fallbackReason, "GEMINI_TIMEOUT");

    // Case 3: Malformed JSON from LLM
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "{not-json" }] } }] }),
        { status: 200 }
      )) as typeof fetch;
    const malformed = await extractPaymentReport(sample, "584120001122", { apiKey: "k" });
    assert.equal(malformed.ok, true);
    assert.equal(malformed.fallbackReason, "GEMINI_NETWORK_OR_PARSE_ERROR");
  });

  it("enforces idempotency after success while allowing retries after transient failures", async () => {
    let shouldFail = true;
    const processor = new WhatsAppWebhookProcessor({
      onBeforePersist: () => {
        if (shouldFail) {
          throw new Error("Transient DB error");
        }
      },
    });
    const payload = {
      messageId: "wamid.TEST_IDEMPOTENCY_RETRY",
      fromPhone: "584120009988",
      timestamp: "2026-10-22T12:00:00Z",
      type: "text" as const,
      textBody: "Cedula: V-20112233 Ref: 123456789 Monto: 30 USD Banco: Zelle",
    };

    // First attempt fails transiently -> messageId must NOT be poisoned
    await assert.rejects(() => processor.processIncomingWebhook(payload), /Transient DB error/);

    // Retry succeeds
    shouldFail = false;
    const retry = await processor.processIncomingWebhook(payload);
    assert.equal(retry.status, "PAYMENT_RECONCILED");

    // Subsequent duplicate delivery is ignored
    const duplicate = await processor.processIncomingWebhook(payload);
    assert.equal(duplicate.status, "DUPLICATE_IGNORED");
  });
});
