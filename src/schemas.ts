import { z } from "zod";

/**
 * Schema 1: B2B Payment Report Extraction
 * Validates strictly extracted payment fields. Missing required financial fields
 * must trigger NEEDS_MANUAL_REVIEW rather than fabricating placeholder values.
 */
export const PaymentReportExtractionSchema = z.object({
  customerIdentifier: z
    .string()
    .min(4, "Customer ID or Tax ID is required"),
  referenceNumber: z
    .string()
    .min(4, "Bank reference number must contain at least 4 characters"),
  amount: z
    .number()
    .positive("Transaction amount must be greater than zero"),
  currency: z.enum(["USD", "VES", "EUR"]),
  originBank: z.string().min(2, "Origin bank or payment platform is required"),
  paymentDate: z.string(),
  senderPhone: z.string(),
  extractionEngine: z.enum(["gemini-2.0-flash", "heuristic-fallback"]),
});

export type PaymentReportExtraction = z.infer<
  typeof PaymentReportExtractionSchema
>;

export const ManualReviewPayloadSchema = z.object({
  reason: z.string().min(3),
  missingFields: z.array(z.string()),
  rawText: z.string(),
  senderPhone: z.string(),
  extractionEngine: z.enum(["gemini-2.0-flash", "heuristic-fallback"]),
});

export type ManualReviewPayload = z.infer<typeof ManualReviewPayloadSchema>;

/**
 * Schema 2: Automated NOC Technical Incident Triage
 */
export const IncidentCategoryEnum = z.enum([
  "OPTICAL_LOS",
  "INTERMITTENT_PACKET_LOSS",
  "HIGH_LATENCY",
  "DNS_ROUTING",
  "NO_DATA_LINK",
]);

export const IncidentSeverityEnum = z.enum([
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
]);

export const TechnicalIncidentTriageSchema = z.object({
  subscriberId: z.string(),
  category: IncidentCategoryEnum,
  severity: IncidentSeverityEnum,
  coordinatesOrAddress: z.string(),
  structuredSummary: z.string(),
  requiresFieldDispatch: z.boolean(),
  senderPhone: z.string(),
  extractionEngine: z.enum(["gemini-2.0-flash", "heuristic-fallback"]),
});

export type TechnicalIncidentTriage = z.infer<
  typeof TechnicalIncidentTriageSchema
>;

/**
 * Schema 3: Normalized Internal Webhook Message
 */
export const WhatsAppWebhookMessageSchema = z.object({
  messageId: z.string().min(5),
  fromPhone: z.string().min(7),
  timestamp: z.string(),
  type: z.enum(["text", "interactive", "image"]),
  textBody: z.string().optional(),
  interactiveId: z.string().optional(),
  mediaId: z.string().optional(),
});

export type WhatsAppWebhookMessage = z.infer<
  typeof WhatsAppWebhookMessageSchema
>;

/**
 * Schema 4: Official Meta WhatsApp Cloud API Webhook Envelope
 * Matches Meta Graph API v19+ `entry[].changes[].value.messages[]` payloads.
 */
const MetaMessageItemSchema = z.object({
  id: z.string().min(5),
  from: z.string().min(7),
  timestamp: z.string(),
  type: z.enum(["text", "interactive", "image"]),
  text: z.object({ body: z.string() }).optional(),
  interactive: z
    .object({
      type: z.enum(["button_reply", "list_reply"]),
      button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
      list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
    })
    .optional(),
  image: z
    .object({
      id: z.string(),
      caption: z.string().optional(),
    })
    .optional(),
});

export const MetaCloudWebhookEnvelopeSchema = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      id: z.string(),
      changes: z.array(
        z.object({
          field: z.literal("messages"),
          value: z.object({
            messaging_product: z.literal("whatsapp"),
            messages: z.array(MetaMessageItemSchema).optional(),
          }),
        })
      ),
    })
  ),
});

export type MetaCloudWebhookEnvelope = z.infer<
  typeof MetaCloudWebhookEnvelopeSchema
>;

/**
 * Converts a raw Meta Cloud API timestamp (Unix seconds string or ISO string)
 * into an ISO-8601 UTC timestamp string.
 */
function normalizeTimestamp(raw: string): string {
  if (/^\d{9,12}$/.test(raw)) {
    return new Date(Number(raw) * 1000).toISOString();
  }
  return raw;
}

/**
 * Extracts normalized internal messages from an official Meta WhatsApp Cloud API envelope.
 */
export function normalizeMetaWebhookEnvelope(
  rawEnvelope: unknown
): WhatsAppWebhookMessage[] {
  const envelope = MetaCloudWebhookEnvelopeSchema.parse(rawEnvelope);
  const messages: WhatsAppWebhookMessage[] = [];

  for (const entry of envelope.entry) {
    for (const change of entry.changes) {
      for (const item of change.value.messages ?? []) {
        const interactiveReply =
          item.interactive?.button_reply ?? item.interactive?.list_reply;
        const textBody =
          item.text?.body ??
          item.image?.caption ??
          interactiveReply?.title ??
          "";

        messages.push(
          WhatsAppWebhookMessageSchema.parse({
            messageId: item.id,
            fromPhone: item.from,
            timestamp: normalizeTimestamp(item.timestamp),
            type: item.type,
            textBody,
            interactiveId: interactiveReply?.id,
            mediaId: item.image?.id,
          })
        );
      }
    }
  }

  return messages;
}
