# WhatsApp + Gemini B2B Payment Conciliator & NOC Triage Engine

[![CI](https://github.com/anthony-huice/whatsapp-gemini-conciliator/actions/workflows/ci.yml/badge.svg)](https://github.com/anthony-huice/whatsapp-gemini-conciliator/actions/workflows/ci.yml)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

Motor desacoplado en TypeScript/Node.js para **conciliación de reportes de pago B2B y triaje de incidencias NOC** desde webhooks firmados de **Meta WhatsApp Cloud API**, combinando extracción estructurada con **Google Gemini** (`x-goog-api-key`, `AbortSignal.timeout()`), validación estricta con **Zod** y respaldo determinista por reglas.

> **Contexto:** Implementación pública y sanitizada de la arquitectura de mensajería operativa que procesa +200 conciliaciones de pago y tickets técnicos mensuales en producción.

---

## Decisiones clave de ingeniería

1. **Verificación HMAC-SHA256 sobre bytes crudos ([`src/webhookHandler.ts`](./src/webhookHandler.ts)):**
   * `verifyWhatsAppSignature()` valida `X-Hub-Signature-256` con `node:crypto` (`createHmac` + `timingSafeEqual`) antes de parsear el envelope oficial de Meta (`entry[].changes[].value.messages[]`).
2. **Cero datos financieros fabricados ([`src/conciliatorEngine.ts`](./src/conciliatorEngine.ts)):**
   * Ni el extractor LLM ni el parser de respaldo inventan montos o referencias por defecto. Mensajes conversacionales o incompletos (ej. `"Hola buenos dias"`) se enrutan explícitamente a `NEEDS_MANUAL_REVIEW` indicando `missingFields`.
3. **Resiliencia con timeouts y failover verificable:**
   * Las llamadas a Gemini envían la clave en el header `x-goog-api-key` (nunca en querystring) con `AbortSignal.timeout()`. Ante HTTP `429`, timeouts o JSON inválido, el motor conmuta al analizador por reglas y registra `fallbackReason`.
4. **Idempotencia segura ante fallos transitorios:**
   * `WhatsAppWebhookProcessor` registra el `wamid` únicamente **después** de completar el procesamiento y persistencia (evitando perder pagos si ocurre un error transitorio antes del commit). Incluye contrato `IdempotencyStore` y migración SQL con RLS + RPC `SECURITY DEFINER` atómico ([`supabase/migrations/001_conciliator_schema.sql`](./supabase/migrations/001_conciliator_schema.sql)).
5. **Triaje NOC preciso en español:**
   * Clasifica incidencias (`OPTICAL_LOS`, `NO_DATA_LINK`, `INTERMITTENT_PACKET_LOSS`, `DNS_ROUTING`, `HIGH_LATENCY`) evitando falsos positivos léxicos (ej. el artículo `"los"` en español) y conservando abreviaturas de dirección (`Urb.`, `Av.`).

---

## Ejecución local

Requiere **Node.js >= 22.0.0**. No requiere claves de Meta ni de Gemini para ejecutar la suite de pruebas ni el simulador firmado:

```bash
git clone https://github.com/anthony-huice/whatsapp-gemini-conciliator.git
cd whatsapp-gemini-conciliator
npm install
npm run typecheck
npm run build
npm test
npm run simulate
```

---

## Autor

**Anthony Huice** — Full-Stack Software Engineer  
[LinkedIn](https://www.linkedin.com/in/anthony-huice) · [GitHub](https://github.com/anthony-huice) · [anthonyhuice92@gmail.com](mailto:anthonyhuice92@gmail.com)
