import {
  computeWhatsAppSignature,
  WhatsAppWebhookProcessor,
} from "../src/webhookHandler.js";

const DEMO_APP_SECRET = "sandbox-demo-hmac-secret";

function buildMetaEnvelope(message: Record<string, unknown>) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_DEMO_001",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

const SIMULATED_META_ENVELOPES = [
  buildMetaEnvelope({
    id: "wamid.HBgMNTg0MTIwMDAxMTIyFQIAEhggMDE",
    from: "584120001122",
    timestamp: "1761128100",
    type: "text",
    text: {
      body: "Cedula: V-19823411 Ref: 0094827162 Monto: 35.00 USD Banco: Mercantil",
    },
  }),
  buildMetaEnvelope({
    id: "wamid.HBgMNTg0MTQwMDAzMzQ0FQIAEhggMDI",
    from: "584140003344",
    timestamp: "1761128300",
    type: "text",
    text: { body: "24910234 883920194 1420.50 BS Banesco" },
  }),
  buildMetaEnvelope({
    // Duplicate delivery of Event #1 (simulating Meta network retry)
    id: "wamid.HBgMNTg0MTIwMDAxMTIyFQIAEhggMDE",
    from: "584120001122",
    timestamp: "1761128102",
    type: "text",
    text: {
      body: "Cedula: V-19823411 Ref: 0094827162 Monto: 35.00 USD Banco: Mercantil",
    },
  }),
  buildMetaEnvelope({
    // Conversational non-payment message -> must route to NEEDS_MANUAL_REVIEW
    id: "wamid.HBgMNTg0MTIwMDA4ODk5FQIAEhggMDU",
    from: "584120008899",
    timestamp: "1761128500",
    type: "text",
    text: { body: "Hola buenos dias, quiero consultar mi saldo" },
  }),
  buildMetaEnvelope({
    id: "wamid.HBgMNTg0MjQwMDA1NTY2FQIAEhggMDM",
    from: "584240005566",
    timestamp: "1761130930",
    type: "text",
    text: {
      body: "Abonado: 109482 Sector: Urb. Las Palmas Calle 4. Tengo luz roja en el equipo.",
    },
  }),
  buildMetaEnvelope({
    // Spanish sentence containing article "los" -> must NOT trigger OPTICAL_LOS
    id: "wamid.HBgMNTg0MTYwMDA3Nzg4FQIAEhggMDQ",
    from: "584160007788",
    timestamp: "1761132645",
    type: "text",
    text: {
      body: "Contrato: 88391 Sector: Centro Av. Miranda. El internet esta lento todos los dias en la noche.",
    },
  }),
];

async function runSimulation() {
  console.log("=========================================================================");
  console.log("  WHATSAPP + GEMINI CONCILIATOR — SIGNED META WEBHOOK SIMULATOR (6 EVENTS)");
  console.log("=========================================================================\n");

  const processor = new WhatsAppWebhookProcessor();

  for (const [idx, envelope] of SIMULATED_META_ENVELOPES.entries()) {
    const rawBody = JSON.stringify(envelope);
    const signature = computeWhatsAppSignature(rawBody, DEMO_APP_SECRET);
    const results = await processor.processSignedMetaWebhook(
      rawBody,
      signature,
      DEMO_APP_SECRET
    );
    console.log(`[Event #${idx + 1}] HMAC verified (${signature.slice(0, 20)}...)`);
    console.log(JSON.stringify(results, null, 2));
    console.log("-------------------------------------------------------------------------");
  }
}

runSimulation().catch((err) => {
  console.error("Simulation failed:", err);
  process.exit(1);
});
