import {
  ManualReviewPayload,
  ManualReviewPayloadSchema,
  PaymentReportExtraction,
  PaymentReportExtractionSchema,
  TechnicalIncidentTriage,
  TechnicalIncidentTriageSchema,
} from "./schemas.js";

const KNOWN_BANKS_REGEX =
  /\b(banesco|mercantil|provincial|bbva|venezuela|bdv|bancamiga|bnc|bancaribe|zelle|binance|zinli|wally|stripe|paypal)\b/i;

const OPTICAL_LOS_REGEX =
  /\bluz\s+roja\b|\bfibra\s+cortada\b|\boptical[\s_-]?los\b|\blos\s+(?:rojo|en\s+rojo|parpadeando|encendido)\b|\bled\s+los\b|\b(?:pon|onu|ont)\s+en\s+rojo\b|\bp[ée]rdida\s+de\s+se[ñn]al\s+[óo]ptica\b/i;

const DEFAULT_GEMINI_TIMEOUT_MS = 4000;

export type PaymentExtractionResult =
  | {
      ok: true;
      data: PaymentReportExtraction;
      fallbackReason?: string;
    }
  | {
      ok: false;
      review: ManualReviewPayload;
      fallbackReason?: string;
    };

/**
 * Rule-based payment parser used when the Gemini API is unavailable, times out,
 * returns rate-limit/server errors, or no API key is configured.
 *
 * Strictly avoids inventing placeholder amounts or references: if required
 * financial fields are missing, returns `{ ok: false }` for manual review.
 */
export function extractPaymentFallbackJS(
  rawText: string,
  senderPhone: string,
  referenceDateIso = new Date().toISOString().slice(0, 10)
): PaymentExtractionResult {
  const txt = (rawText || "").trim();

  const idMatch = txt.match(
    /(?:cedula|cédula|id|abonado|ci|rif)\s*:?\s*([VvEeJjPp]?-?\d{6,10})/i
  );
  const refMatch = txt.match(
    /(?:ref|referencia|comprobante|nro|num|#)\s*:?\s*(\d{4,16})/i
  );
  const amountLabeledMatch = txt.match(
    /(?:monto|pago|total|\$|usd|bs|ves|eur)\s*:?\s*(\d+(?:[.,]\d{1,2})?)/i
  );
  const currencyMatch = txt.match(/(?:\b(USD|VES|BS|EUR)\b|\$)/i);
  const bankMatch = txt.match(KNOWN_BANKS_REGEX);

  const tokens = txt.split(/[\s,;\n]+/).filter(Boolean);
  const numericTokens = tokens.filter(
    (t) => /^\d+(?:[.,]\d{1,2})?$/.test(t) || /^[VvEeJjPp]-?\d{6,10}$/.test(t)
  );

  // Positional parsing only applies when at least 3 numeric/ID tokens are present
  const positionalId = numericTokens.length >= 3 ? numericTokens[0] : undefined;
  const positionalRef =
    numericTokens.length >= 3 ? numericTokens[1] : undefined;
  const positionalAmount =
    numericTokens.length >= 3 ? numericTokens[2] : undefined;

  const customerIdentifier = idMatch?.[1] ?? positionalId;
  const referenceNumber = refMatch?.[1] ?? positionalRef;
  const rawAmountStr = amountLabeledMatch?.[1] ?? positionalAmount;
  const parsedAmount = rawAmountStr
    ? Number.parseFloat(rawAmountStr.replace(",", "."))
    : Number.NaN;

  let currency: "USD" | "VES" | "EUR" | undefined;
  if (currencyMatch) {
    const token = currencyMatch[0].toUpperCase();
    if (token === "BS" || token === "VES") currency = "VES";
    else if (token === "EUR") currency = "EUR";
    else currency = "USD";
  }

  const missingFields: string[] = [];
  if (!customerIdentifier || customerIdentifier.length < 4) {
    missingFields.push("customerIdentifier");
  }
  if (!referenceNumber || referenceNumber.length < 4) {
    missingFields.push("referenceNumber");
  }
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    missingFields.push("amount");
  }
  if (!currency) {
    missingFields.push("currency");
  }
  if (!bankMatch?.[1]) {
    missingFields.push("originBank");
  }

  if (missingFields.length > 0) {
    return {
      ok: false,
      review: ManualReviewPayloadSchema.parse({
        reason: "Incomplete or non-payment message; required financial fields missing.",
        missingFields,
        rawText: txt,
        senderPhone,
        extractionEngine: "heuristic-fallback",
      }),
    };
  }

  const rawBank = bankMatch![1];
  const originBank =
    rawBank.charAt(0).toUpperCase() + rawBank.slice(1).toLowerCase();

  const parsed = PaymentReportExtractionSchema.safeParse({
    customerIdentifier,
    referenceNumber,
    amount: parsedAmount,
    currency,
    originBank,
    paymentDate: referenceDateIso,
    senderPhone,
    extractionEngine: "heuristic-fallback",
  });

  if (!parsed.success) {
    return {
      ok: false,
      review: ManualReviewPayloadSchema.parse({
        reason: "Extracted payment fields failed schema validation.",
        missingFields: parsed.error.issues.map((i) => i.path.join(".")),
        rawText: txt,
        senderPhone,
        extractionEngine: "heuristic-fallback",
      }),
    };
  }

  return { ok: true, data: parsed.data };
}

export interface ExtractPaymentOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  referenceDateIso?: string;
}

/**
 * Extracts structured B2B payment data via Google Gemini (JSON mode, temp 0.1)
 * using the `x-goog-api-key` header and `AbortSignal.timeout()`. Automatically
 * falls back to `extractPaymentFallbackJS` on network/HTTP/timeout/schema failures.
 */
export async function extractPaymentReport(
  rawText: string,
  senderPhone: string,
  options?: ExtractPaymentOptions
): Promise<PaymentExtractionResult> {
  const apiKey = options?.apiKey ?? process.env.GEMINI_API_KEY;
  const dateIso =
    options?.referenceDateIso ?? new Date().toISOString().slice(0, 10);

  if (!apiKey) {
    const res = extractPaymentFallbackJS(rawText, senderPhone, dateIso);
    return { ...res, fallbackReason: "GEMINI_API_KEY_NOT_SET" };
  }

  const model = options?.model ?? process.env.GEMINI_MODEL ?? "gemini-2.0-flash";
  const timeoutMs =
    options?.timeoutMs ??
    (Number(process.env.GEMINI_TIMEOUT_MS) || DEFAULT_GEMINI_TIMEOUT_MS);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const prompt = `Extract payment reconciliation fields from the following WhatsApp message and return ONLY a valid JSON object. If the message is NOT a payment report or lacks required fields, return {"isPaymentReport": false, "missingFields": [...]}.
Schema when valid:
{
  "isPaymentReport": true,
  "customerIdentifier": "string (Customer ID, National ID, or Contract Number)",
  "referenceNumber": "string (Bank transaction reference number)",
  "amount": 0.00,
  "currency": "USD" | "VES" | "EUR",
  "originBank": "string (Bank or payment platform name)"
}

Message: ${JSON.stringify(rawText)}`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          response_mime_type: "application/json",
          temperature: 0.1,
        },
      }),
    });

    if (!res.ok) {
      const fb = extractPaymentFallbackJS(rawText, senderPhone, dateIso);
      return { ...fb, fallbackReason: `GEMINI_HTTP_${res.status}` };
    }

    const payload = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const jsonText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!jsonText) {
      const fb = extractPaymentFallbackJS(rawText, senderPhone, dateIso);
      return { ...fb, fallbackReason: "GEMINI_EMPTY_RESPONSE" };
    }

    const parsedJson = JSON.parse(jsonText) as Record<string, unknown>;
    if (parsedJson.isPaymentReport === false) {
      const missing = Array.isArray(parsedJson.missingFields)
        ? parsedJson.missingFields.map(String)
        : ["paymentDetails"];
      return {
        ok: false,
        review: ManualReviewPayloadSchema.parse({
          reason: "Message classified as non-payment or incomplete by LLM.",
          missingFields: missing,
          rawText: rawText.trim(),
          senderPhone,
          extractionEngine: "gemini-2.0-flash",
        }),
      };
    }

    const validated = PaymentReportExtractionSchema.safeParse({
      customerIdentifier: parsedJson.customerIdentifier,
      referenceNumber: parsedJson.referenceNumber,
      amount:
        typeof parsedJson.amount === "number"
          ? parsedJson.amount
          : Number(parsedJson.amount),
      currency: parsedJson.currency,
      originBank: parsedJson.originBank,
      paymentDate: dateIso,
      senderPhone,
      extractionEngine: "gemini-2.0-flash",
    });

    if (!validated.success) {
      const fb = extractPaymentFallbackJS(rawText, senderPhone, dateIso);
      return { ...fb, fallbackReason: "GEMINI_SCHEMA_MISMATCH" };
    }

    return { ok: true, data: validated.data };
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    const fb = extractPaymentFallbackJS(rawText, senderPhone, dateIso);
    return {
      ...fb,
      fallbackReason: isTimeout ? "GEMINI_TIMEOUT" : "GEMINI_NETWORK_OR_PARSE_ERROR",
    };
  }
}

/**
 * Extracts street/sector address while preserving Spanish abbreviations
 * such as "Urb.", "Av.", "C.", "Edif.", and "Nro.".
 */
export function extractAddress(rawText: string): string {
  const match = rawText.match(
    /(?:sector|direcci[oó]n|ubicaci[oó]n)\s*:?\s*(.+?)(?=(?:(?<!\b(?:urb|av|c|edif|nro|res|mz|sec|sta|sto))\.\s+|[\n;]|$))/i
  );
  if (match?.[1]) {
    return match[1].trim().replace(/\.+$/, "");
  }

  const fallback = rawText.match(
    /\b((?:urb\.?|urbanizaci[oó]n|av\.?|avenida|calle)\s+[^;\n]+?)(?=(?:(?<!\b(?:urb|av|c|edif|nro|res|mz|sec|sta|sto))\.\s+|[\n;]|$))/i
  );
  if (fallback?.[1]) {
    return fallback[1].trim().replace(/\.+$/, "");
  }

  return "Pending Geolocation";
}

/**
 * Classifies customer technical support incidents into NOC operational categories,
 * assigning severity and determining whether an on-site fiber/field crew is required.
 */
export function triageTechnicalIncident(
  rawText: string,
  senderPhone: string,
  interactiveCode?: string
): TechnicalIncidentTriage {
  const txt = (rawText || "").toLowerCase();
  const code = (interactiveCode || "").toLowerCase();

  const idMatch = rawText.match(
    /(?:abonado|contrato|id|ci)\s*:?\s*([VvEeJjPp]?-?\d{5,10})/i
  );
  const subscriberId = idMatch?.[1] || "SUB-PENDING";
  const coordinatesOrAddress = extractAddress(rawText);

  if (code === "falla_luz_roja" || OPTICAL_LOS_REGEX.test(rawText)) {
    return TechnicalIncidentTriageSchema.parse({
      subscriberId,
      category: "OPTICAL_LOS",
      severity: "CRITICAL",
      coordinatesOrAddress,
      structuredSummary:
        "Optical Loss of Signal (LOS) detected on customer ONU terminal. Physical fiber drop or NAP splitter inspection required.",
      requiresFieldDispatch: true,
      senderPhone,
      extractionEngine: "heuristic-fallback",
    });
  }

  if (
    code === "falla_sin_datos" ||
    txt.includes("sin internet") ||
    txt.includes("no recibe datos") ||
    txt.includes("wan desconectado")
  ) {
    return TechnicalIncidentTriageSchema.parse({
      subscriberId,
      category: "NO_DATA_LINK",
      severity: "HIGH",
      coordinatesOrAddress,
      structuredSummary:
        "Optical link active but PPPoE/DHCP WAN session is down. Requires NOC OLT profile verification.",
      requiresFieldDispatch: false,
      senderPhone,
      extractionEngine: "heuristic-fallback",
    });
  }

  if (
    code === "falla_intermitencia" ||
    txt.includes("intermitente") ||
    txt.includes("se cae") ||
    txt.includes("microcortes")
  ) {
    return TechnicalIncidentTriageSchema.parse({
      subscriberId,
      category: "INTERMITTENT_PACKET_LOSS",
      severity: "MEDIUM",
      coordinatesOrAddress,
      structuredSummary:
        "Intermittent packet loss reported. Check optical attenuation (dBm) and Wi-Fi channel interference.",
      requiresFieldDispatch: false,
      senderPhone,
      extractionEngine: "heuristic-fallback",
    });
  }

  if (
    code === "falla_paginas" ||
    txt.includes("no abren") ||
    txt.includes("dns")
  ) {
    return TechnicalIncidentTriageSchema.parse({
      subscriberId,
      category: "DNS_ROUTING",
      severity: "LOW",
      coordinatesOrAddress,
      structuredSummary:
        "Selective domain resolution failure. Verify upstream DNS resolvers or BGP routing.",
      requiresFieldDispatch: false,
      senderPhone,
      extractionEngine: "heuristic-fallback",
    });
  }

  return TechnicalIncidentTriageSchema.parse({
    subscriberId,
    category: "HIGH_LATENCY",
    severity: "MEDIUM",
    coordinatesOrAddress,
    structuredSummary:
      "Throughput degradation or high latency reported during peak hours.",
    requiresFieldDispatch: false,
    senderPhone,
    extractionEngine: "heuristic-fallback",
  });
}
