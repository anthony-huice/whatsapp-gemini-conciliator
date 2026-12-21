import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ExtractPaymentOptions,
  extractPaymentReport,
  triageTechnicalIncident,
} from "./conciliatorEngine.js";
import {
  ManualReviewPayload,
  normalizeMetaWebhookEnvelope,
  PaymentReportExtraction,
  TechnicalIncidentTriage,
  WhatsAppWebhookMessage,
  WhatsAppWebhookMessageSchema,
} from "./schemas.js";

export type WebhookProcessingResult =
  | {
      status: "DUPLICATE_IGNORED";
      messageId: string;
    }
  | {
      status: "PAYMENT_RECONCILED";
      messageId: string;
      data: PaymentReportExtraction;
      fallbackReason?: string;
    }
  | {
      status: "NEEDS_MANUAL_REVIEW";
      messageId: string;
      review: ManualReviewPayload;
      fallbackReason?: string;
    }
  | {
      status: "INCIDENT_TRIAGED";
      messageId: string;
      data: TechnicalIncidentTriage;
    };

/**
 * Storage contract for webhook idempotency. In multi-instance serverless
 * deployments, back this interface with PostgreSQL (`webhook_idempotency_logs`)
 * or Redis instead of process-local memory.
 */
export interface IdempotencyStore {
  has(messageId: string): boolean | Promise<boolean>;
  markProcessed(messageId: string): void | Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly processed = new Set<string>();

  public has(messageId: string): boolean {
    return this.processed.has(messageId);
  }

  public markProcessed(messageId: string): void {
    this.processed.add(messageId);
  }
}

/**
 * Computes the Meta `X-Hub-Signature-256` header value (`sha256=<hex>`).
 */
export function computeWhatsAppSignature(
  rawBody: string | Buffer,
  appSecret: string
): string {
  const digest = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

/**
 * Verifies Meta's `X-Hub-Signature-256` HMAC header using constant-time comparison
 * (`crypto.timingSafeEqual`) over the raw request body bytes.
 */
export function verifyWhatsAppSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  appSecret: string
): boolean {
  if (!signatureHeader || !appSecret) {
    return false;
  }
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) {
    return false;
  }

  const expectedHex = createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(match[1], "hex");

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

export class InvalidWebhookSignatureError extends Error {
  public readonly statusCode = 401;

  constructor(message = "Invalid or missing X-Hub-Signature-256 header.") {
    super(message);
    this.name = "InvalidWebhookSignatureError";
  }
}

/**
 * Idempotent Webhook Processor keyed by Meta's `wamid` (`messageId`).
 * Marks messages as processed only after business logic completes so transient
 * runtime errors do not silently drop payments on Meta retries.
 */
export class WhatsAppWebhookProcessor {
  private readonly store: IdempotencyStore;
  private readonly paymentOptions?: ExtractPaymentOptions;
  private readonly onBeforePersist?: (
    result: Exclude<WebhookProcessingResult, { status: "DUPLICATE_IGNORED" }>
  ) => void | Promise<void>;

  constructor(options?: {
    store?: IdempotencyStore;
    paymentOptions?: ExtractPaymentOptions;
    onBeforePersist?: (
      result: Exclude<WebhookProcessingResult, { status: "DUPLICATE_IGNORED" }>
    ) => void | Promise<void>;
  }) {
    this.store = options?.store ?? new InMemoryIdempotencyStore();
    this.paymentOptions = options?.paymentOptions;
    this.onBeforePersist = options?.onBeforePersist;
  }

  public async processIncomingWebhook(
    rawPayload: unknown
  ): Promise<WebhookProcessingResult> {
    const msg: WhatsAppWebhookMessage =
      WhatsAppWebhookMessageSchema.parse(rawPayload);

    if (await this.store.has(msg.messageId)) {
      return {
        status: "DUPLICATE_IGNORED",
        messageId: msg.messageId,
      };
    }

    const body = msg.textBody || "";
    const isIncident =
      (msg.interactiveId && msg.interactiveId.startsWith("falla_")) ||
      /\b(luz roja|falla|sin internet|lento|intermitente|cortada|aver[ií]a|microcortes|dns)\b/i.test(
        body
      );

    let result: Exclude<
      WebhookProcessingResult,
      { status: "DUPLICATE_IGNORED" }
    >;

    if (isIncident) {
      const triage = triageTechnicalIncident(
        body,
        msg.fromPhone,
        msg.interactiveId
      );
      result = {
        status: "INCIDENT_TRIAGED",
        messageId: msg.messageId,
        data: triage,
      };
    } else {
      const extraction = await extractPaymentReport(body, msg.fromPhone, {
        ...this.paymentOptions,
        referenceDateIso: msg.timestamp.slice(0, 10),
      });

      if (extraction.ok) {
        result = {
          status: "PAYMENT_RECONCILED",
          messageId: msg.messageId,
          data: extraction.data,
          ...(extraction.fallbackReason
            ? { fallbackReason: extraction.fallbackReason }
            : {}),
        };
      } else {
        result = {
          status: "NEEDS_MANUAL_REVIEW",
          messageId: msg.messageId,
          review: extraction.review,
          ...(extraction.fallbackReason
            ? { fallbackReason: extraction.fallbackReason }
            : {}),
        };
      }
    }

    if (this.onBeforePersist) {
      await this.onBeforePersist(result);
    }

    // Persist idempotency key ONLY after processing/persistence succeeds
    await this.store.markProcessed(msg.messageId);
    return result;
  }

  /**
   * Verifies `X-Hub-Signature-256` over raw request bytes, parses an official
   * Meta WhatsApp Cloud API webhook envelope, and processes each contained message.
   */
  public async processSignedMetaWebhook(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    appSecret = process.env.WHATSAPP_APP_SECRET || ""
  ): Promise<WebhookProcessingResult[]> {
    if (!verifyWhatsAppSignature(rawBody, signatureHeader, appSecret)) {
      throw new InvalidWebhookSignatureError();
    }

    const parsedJson: unknown = JSON.parse(
      typeof rawBody === "string" ? rawBody : rawBody.toString("utf-8")
    );
    const messages = normalizeMetaWebhookEnvelope(parsedJson);
    const results: WebhookProcessingResult[] = [];

    for (const msg of messages) {
      results.push(await this.processIncomingWebhook(msg));
    }
    return results;
  }
}
