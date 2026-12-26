import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { parse } from "csv-parse";
import { onRequest } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFunctions } from "firebase-admin/functions";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { createClient } from "@supabase/supabase-js";

if (!getApps().length) initializeApp();

export { accountFreeTrialsSweep } from "./accountFreeTrials";

type BankRecord = Record<string, string>;
type InvoicePayload = { eventType?: string; record?: { id?: string; status?: string; organization_id?: string; invoice_number?: string }; old_record?: { status?: string }; correlationId?: string; correlation_id?: string };
type ImportPayload = { importId?: string; organizationId?: string; storageKey?: string; fileUrl?: string; correlationId?: string; correlation_id?: string };
type ReceiptPayload = { receiptId?: string; organizationId?: string; correlationId?: string; correlation_id?: string };
type Stage = "validation" | "supabase_reads" | "pdf" | "b2" | "receipt_update" | "brevo";
type ErrorEnvelope = { ok: false; stage: Stage; retryable: boolean; correlationId: string; error: string };

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required secret: ${name}`);
  return value;
};

const supabase = () => createClient(required("SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { autoRefreshToken: false, persistSession: false },
});

const b2 = () => new S3Client({
  region: process.env.B2_REGION || "us-east-1",
  endpoint: required("B2_ENDPOINT"),
  credentials: {
    accessKeyId: required("B2_KEY_ID"),
    secretAccessKey: required("B2_APPLICATION_KEY"),
  },
});

const bucket = () => required("B2_BUCKET_NAME");

function verifyWebhook(request: any, rawBody: Buffer): void {
  const secret = process.env.SUPABASE_WEBHOOK_SECRET;
  if (!secret) throw new Error("Webhook authentication is not configured");
  const signature = request.header("x-supabase-webhook-signature");
  const configuredSecret = request.header("x-webhook-secret");
  const authorization = request.header("authorization");
  if (configuredSecret === secret || authorization === `Bearer ${secret}`) return;
  if (!signature) throw new Error("Missing webhook signature");
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = Buffer.from(signature, "utf8");
  const calculated = Buffer.from(expected, "utf8");
  if (provided.length !== calculated.length || !timingSafeEqual(provided, calculated)) {
    throw new Error("Invalid webhook signature");
  }
}

function jsonBody(request: any): { value: unknown; raw: Buffer } {
  const raw = Buffer.isBuffer(request.rawBody)
    ? request.rawBody
    : Buffer.from(JSON.stringify(request.body ?? {}));
  return { value: request.body ?? JSON.parse(raw.toString("utf8")), raw };
}

function correlationId(request: any, payload: unknown): string {
  const body = payload as { correlationId?: unknown; correlation_id?: unknown };
  const header = request.header("x-correlation-id") || request.header("x-request-id");
  const candidate = body?.correlationId || body?.correlation_id || header;
  return typeof candidate === "string" && candidate.length <= 128 ? candidate : randomUUID();
}

function logStage(stage: Stage, correlationIdValue: string, details: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ service: "books", stage, correlationId: correlationIdValue, ...details }));
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Books operation failed";
  return message
    .replace(/(SUPABASE_SERVICE_ROLE_KEY|B2_APPLICATION_KEY|BREVO_API_KEY|SUPABASE_WEBHOOK_SECRET|GEMINI_API_KEY)=[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 2000);
}

function retryableFor(stage: Stage, error: unknown): boolean {
  if (stage === "validation" || stage === "pdf") return false;
  const message = safeError(error).toLowerCase();
  return !message.includes("not found") && !message.includes("missing") && !message.includes("invalid");
}

function failure(stage: Stage, correlationIdValue: string, error: unknown): Error & { envelope: ErrorEnvelope } {
  const result = new Error(safeError(error)) as Error & { envelope: ErrorEnvelope };
  result.envelope = { ok: false, stage, retryable: retryableFor(stage, error), correlationId: correlationIdValue, error: stage === "validation" ? safeError(error) : "Books operation failed" };
  return result;
}

function normalizeHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function findHeader(headers: string[], candidates: string[]): string | undefined {
  const normalized = new Map(headers.map((header) => [normalizeHeader(header), header]));
  return candidates.map(normalizeHeader).map((candidate) => normalized.get(candidate)).find(Boolean);
}

function parseAmount(value: string | undefined): number {
  if (!value) return 0;
  const normalized = value.replace(/[(),\s]/g, "").replace(/,/g, "");
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : 0;
}

function parseDate(value: string | undefined): string {
  if (!value) throw new Error("Bank row is missing a transaction date");
  const trimmed = value.trim();
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid transaction date");
  return date.toISOString().slice(0, 10);
}

async function readObject(key: string): Promise<Buffer> {
  const response = await b2().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  if (!response.Body) throw new Error("B2 returned an empty file");
  return Buffer.from(await response.Body.transformToByteArray());
}

async function readImportFile(payload: ImportPayload): Promise<Buffer> {
  if (payload.storageKey) return readObject(payload.storageKey);
  if (!payload.fileUrl) throw new Error("A B2 storageKey or approved fileUrl is required");
  const allowedHosts = [process.env.B2_ENDPOINT, process.env.B2_PUBLIC_URL]
    .filter(Boolean)
    .map((value) => new URL(value as string).hostname);
  const url = new URL(payload.fileUrl);
  if (!allowedHosts.includes(url.hostname)) throw new Error("fileUrl is not an approved B2 URL");
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not download bank file");
  return Buffer.from(await response.arrayBuffer());
}

async function insertBankRows(importId: string, organizationId: string, currencyCode: string, csv: Buffer): Promise<number> {
  const records = await new Promise<BankRecord[]>((resolve, reject) => {
    const rows: BankRecord[] = [];
    const parser = parse({ columns: true, skip_empty_lines: true, trim: true, relax_column_count: true });
    parser.on("readable", () => {
      let row: BankRecord | null;
      while ((row = parser.read() as BankRecord | null)) rows.push(row);
    });
    parser.once("error", reject);
    parser.once("end", () => resolve(rows));
    Readable.from([csv]).pipe(parser);
  });

  if (!records.length) throw new Error("The bank CSV contains no rows");
  const headers = Object.keys(records[0]);
  const dateHeader = findHeader(headers, ["date", "transaction date", "value date"]);
  const descriptionHeader = findHeader(headers, ["description", "transaction description", "narration", "extended text"]);
  const referenceHeader = findHeader(headers, ["reference", "reference number", "cheque no", "cheque number"]);
  const amountHeader = findHeader(headers, ["amount", "value", "net"]);
  const debitHeader = findHeader(headers, ["debit", "debits", "amount out", "withdrawal"]);
  const creditHeader = findHeader(headers, ["credit", "credits", "amount in", "deposit"]);
  if (!dateHeader || !descriptionHeader || (!amountHeader && !debitHeader && !creditHeader)) {
    throw new Error("CSV must contain date, description/narration, and amount or debit/credit columns");
  }

  const client = supabase();
  let count = 0;
  for (let index = 0; index < records.length; index += 500) {
    const batch = records.slice(index, index + 500).map((row) => ({
      import_id: importId,
      organization_id: organizationId,
      transaction_date: parseDate(row[dateHeader]),
      description: row[descriptionHeader]?.trim() || "Bank transaction",
      amount: amountHeader ? parseAmount(row[amountHeader]) : parseAmount(row[creditHeader!]) - parseAmount(row[debitHeader!]),
      currency_code: currencyCode,
      reference: referenceHeader ? row[referenceHeader]?.trim() || null : null,
      status: "pending",
    }));
    const { error } = await client.from("books_bank_import_rows").insert(batch);
    if (error) throw error;
    count += batch.length;
  }
  return count;
}

type InvoiceDocument = { buffer: Buffer; fileName: string; recipient: string | null; subject: string; invoiceNumber: string; organizationId: string; loyaltySummary: { status: string; pointsEarned: number; currentBalance: number } | null };

function isValidEmail(value: string | null | undefined): value is string {
  return Boolean(value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()));
}

async function createInvoicePdf(invoiceId: string, documentKind: "invoice" | "receipt"): Promise<InvoiceDocument> {
  const client = supabase();
  const { data: invoice, error: invoiceError } = await client.from("books_invoices").select("id,invoice_number,issue_date,due_date,currency_code,subtotal,tax_amount,tax_rate_percentage,other_charges,total_due,organization_id,contact_id,invoice_storage_key,receipt_storage_key,notes,buyer_tax_id").eq("id", invoiceId).single();
  if (invoiceError || !invoice) throw invoiceError || new Error("Invoice not found");
  if (!invoice.contact_id) throw new Error("Invoice has no customer contact");
  if (invoice.invoice_number.startsWith("TASK-")) {
    const { data: taskInvoice, error: taskInvoiceError } = await client.from("worker_task_invoices").select("hotel_currency_code,hotel_amount,hotel_tax_amount").eq("invoice_id", invoice.id).maybeSingle();
    if (taskInvoiceError) throw taskInvoiceError;
    if (taskInvoice) {
      invoice.currency_code = taskInvoice.hotel_currency_code;
      invoice.total_due = Number(taskInvoice.hotel_amount);
      invoice.tax_amount = Number(taskInvoice.hotel_tax_amount);
      invoice.subtotal = Number(taskInvoice.hotel_amount) - Number(taskInvoice.hotel_tax_amount);
    }
  }
  const { data: loyaltyData, error: loyaltyError } = await client.rpc("get_paid_invoice_loyalty_receipt", { target_invoice_id: invoice.id });
  if (loyaltyError) throw loyaltyError;
  const loyaltySummary = loyaltyData as InvoiceDocument["loyaltySummary"];
  const [{ data: organization, error: organizationError }, { data: contact, error: contactError }, { data: lines, error: linesError }] = await Promise.all([
    client.from("books_organizations").select("name,base_currency").eq("id", invoice.organization_id).single(),
    client.from("books_contacts").select("name,email,tax_id").eq("id", invoice.contact_id).single(),
    client.from("books_invoice_lines").select("description,quantity,unit_price,line_total").eq("invoice_id", invoice.id).order("created_at"),
  ]);
  if (organizationError) throw organizationError;
  if (contactError) throw contactError;
  if (linesError) throw linesError;
  const isHotelInvoice = invoice.invoice_number.startsWith("HOTEL-");
  const isWorkerTaskInvoice = invoice.invoice_number.startsWith("TASK-");
  const isVatInclusiveSale = /^(MENU|EVENT)-/.test(invoice.invoice_number);
  const isMenuInvoice = invoice.invoice_number.startsWith("MENU-");
  const menuCharges = isMenuInvoice
    ? await client.from("menu_orders").select("service_fee,tip_amount").eq("books_invoice_id", invoice.id).maybeSingle()
    : null;
  if (menuCharges?.error) throw menuCharges.error;
  const menuServiceFee = Number(menuCharges?.data?.service_fee ?? 0);
  const menuTip = Number(menuCharges?.data?.tip_amount ?? 0);
  let vatAmount: number | null = null;
  let vatInclusiveNet: number | null = null;
  let vatRatePercentage: number | null = null;
  if (isVatInclusiveSale) {
    const { data: vatRate, error: vatRateError } = await client.rpc("books_confirmed_invoice_vat_rate", {
      target_organization_id: invoice.organization_id,
      target_date: invoice.issue_date,
    });
    if (vatRateError) throw vatRateError;
    if (vatRate !== null && vatRate !== undefined) {
      const { data: minorUnits, error: minorUnitsError } = await client.rpc("checkout_currency_minor_units", {
        target_currency: invoice.currency_code,
      });
      if (minorUnitsError) throw minorUnitsError;
      const factor = 10 ** Number(minorUnits);
      const gross = Number(invoice.subtotal) + Number(invoice.tax_amount) + menuServiceFee;
      const net = Math.round((gross / (1 + Number(vatRate) / 100)) * factor) / factor;
      vatAmount = Math.round((gross - net) * factor) / factor;
      vatInclusiveNet = net;
      vatRatePercentage = Number(vatRate);
    }
  }

  const document = new PDFDocument({ margin: 50 });
  const chunks: Buffer[] = [];
  document.on("data", (chunk: Buffer) => chunks.push(chunk));
  const completed = new Promise<Buffer>((resolve, reject) => {
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
  });
  document.fontSize(22).text(organization?.name || "Business", { align: "right" });
  document.moveDown();
  document.fontSize(16).text(`${documentKind === "receipt" ? "Receipt for invoice" : "Invoice"} ${invoice.invoice_number}`);
  document.fontSize(10).text(`Issued: ${invoice.issue_date}`).text(`Due: ${invoice.due_date}`);
  if (documentKind === "receipt") document.fontSize(11).fillColor("#167a42").text("PAID").fillColor("#000000");
  document.moveDown();
  document.fontSize(12).text(`Bill to: ${contact.name}`);
  if (contact.email && !isWorkerTaskInvoice) document.fontSize(10).text(contact.email);
  if (contact.tax_id) document.fontSize(10).text(`Tax ID: ${contact.tax_id}`);
  if (invoice.buyer_tax_id) document.fontSize(10).text(`Buyer TIN / BRN / NIN: ${invoice.buyer_tax_id}`);
  if (invoice.notes) document.fontSize(10).text(invoice.notes.replace(/\s*\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)/i, ""));
  document.moveDown();
  document.fontSize(11).text("Description").text("Amount", { align: "right" });
  const menuTipLines = menuCharges?.data ? ["Tip"] : [];
  const taskGrossAmount = Number(invoice.subtotal) + Number(invoice.tax_amount);
  for (const line of (lines || []).filter((line) => !menuTipLines.includes(line.description))) {
    const unitPrice = isWorkerTaskInvoice ? taskGrossAmount : line.unit_price;
    const lineTotal = isWorkerTaskInvoice ? taskGrossAmount : line.line_total;
    document.fontSize(10).text(`${line.description} (${line.quantity} × ${unitPrice})`).text(`${lineTotal} ${invoice.currency_code}`, { align: "right" });
  }
  document.moveDown();
  if (!isVatInclusiveSale) {
    const vatLabel = isWorkerTaskInvoice ? `VAT (${Number(invoice.tax_rate_percentage)}%)` : "VAT";
    document.text(`Net Amount: ${invoice.subtotal} ${invoice.currency_code}`, { align: "right" });
    document.text(`${vatLabel}: ${invoice.tax_amount} ${invoice.currency_code}`, { align: "right" });
  } else if (vatInclusiveNet !== null) {
    document.text(`Net Amount: ${vatInclusiveNet} ${invoice.currency_code}`, { align: "right" });
  }
  if (menuCharges?.data) {
    if (menuTip > 0) document.text(`Tip: ${menuTip} ${invoice.currency_code}`, { align: "right" });
  } else if (!isMenuInvoice && Number(invoice.other_charges) > 0) {
    const otherChargesLabel = isHotelInvoice ? "Local hotel tax" : "Service fees";
    document.text(`${otherChargesLabel}: ${invoice.other_charges} ${invoice.currency_code}`, { align: "right" });
  }
  document.fontSize(13).text(`Total: ${invoice.total_due} ${invoice.currency_code}`, { align: "right" });
  if (vatAmount !== null && vatRatePercentage !== null) {
    document.moveDown();
    document.fontSize(11).text("VAT summary", { underline: true });
    document.fontSize(10).text(`VAT at ${vatRatePercentage}%: ${vatAmount} ${invoice.currency_code}`);
  }
  if (loyaltySummary) {
    document.moveDown();
    document.fontSize(11).text("Loyalty points", { underline: true });
    const loyaltyText = loyaltySummary.status === "posted"
      ? `Points earned on this purchase: ${loyaltySummary.pointsEarned}. Current balance: ${loyaltySummary.currentBalance}.`
      : loyaltySummary.status === "excluded"
        ? `No points were awarded on this purchase. Current balance: ${loyaltySummary.currentBalance}.`
        : `Points for this purchase are ${loyaltySummary.status.replace(/_/g, " ")}. Current confirmed balance: ${loyaltySummary.currentBalance}.`;
    document.fontSize(10).text(loyaltyText);
  }
  document.end();
  const recipient = !isWorkerTaskInvoice && isValidEmail(contact?.email) ? contact.email.trim() : null;
  const fileName = documentKind === "receipt"
    ? invoice.receipt_storage_key || `books/receipts/${invoice.organization_id}/${invoice.invoice_number}.pdf`
    : invoice.invoice_storage_key || `books/invoices/${invoice.organization_id}/${invoice.invoice_number}.pdf`;
  return { buffer: await completed, fileName, recipient, subject: documentKind === "receipt" ? `Payment receipt - ${invoice.invoice_number}` : `Invoice ${invoice.invoice_number}`, invoiceNumber: invoice.invoice_number, organizationId: invoice.organization_id, loyaltySummary };
}

async function sendBrevoEmail(recipients: string[], subject: string, pdf: Buffer, fileName: string, loyaltySummary: InvoiceDocument["loyaltySummary"], documentKind: "invoice" | "receipt"): Promise<void> {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": required("BREVO_API_KEY"), "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: process.env.BREVO_SENDER_EMAIL || "billing-test@yourplatform.com", name: process.env.BREVO_SENDER_NAME || "Books" },
      to: [{ email: recipients[0] }],
      ...(recipients.length > 1 ? { bcc: recipients.slice(1).map((email) => ({ email })) } : {}),
      subject,
      htmlContent: `<p>${documentKind === "receipt" ? "Your payment is confirmed. The receipt is attached." : "Your invoice is attached."}</p>${loyaltySummary ? `<p>Loyalty points earned on this purchase: ${loyaltySummary.pointsEarned}. Current balance: ${loyaltySummary.currentBalance}.</p>` : ""}`,
      attachment: [{ name: fileName.split("/").pop(), content: pdf.toString("base64") }],
    }),
  });
  if (!response.ok) {
    const details = (await response.text()).slice(0, 1500);
    throw new Error(`Brevo rejected the email (${response.status}): ${details}`);
  }
}

async function updateDeliveryAudit(client: ReturnType<typeof supabase>, correlationIdValue: string, values: Record<string, unknown>): Promise<void> {
  try {
    const { error } = await client.from("books_invoice_webhook_deliveries").update(values).eq("correlation_id", correlationIdValue);
    if (error) logStage("supabase_reads", correlationIdValue, { operation: "delivery_audit_update", updateFailed: true, code: error.code });
  } catch {
    logStage("supabase_reads", correlationIdValue, { operation: "delivery_audit_update", updateFailed: true });
  }
}

const runtimeSecrets = ["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_WEBHOOK_SECRET", "B2_KEY_ID", "B2_APPLICATION_KEY", "BREVO_API_KEY"];

const signDownloadUrl = (storageKey: string, originalName: string): Promise<string> => {
  const filename = originalName.split(/[\\/]/).pop()!
    .replace(/[\r\n";]/g, "_") || "attachment";
  const fallbackFilename = filename.replace(/[^\x20-\x7E]/g, "_");
  const encodedFilename = encodeURIComponent(filename).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const command = new GetObjectCommand({
    Bucket: bucket(),
    Key: storageKey,
    ResponseContentDisposition: `attachment; filename="${fallbackFilename}"; filename*=UTF-8''${encodedFilename}`,
  });
  return getSignedUrl(b2(), command, { expiresIn: 300 });
};

export const createAttachmentDownloadUrl = onRequest({
  region: "us-central1",
  cors: true,
  secrets: ["B2_KEY_ID", "B2_APPLICATION_KEY"],
}, async (request, response) => {
  if (request.method !== "POST") {
    response.status(405).json({ error: "POST required" });
    return;
  }

  const authorization = request.header("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const anonKey = request.header("apikey");
  const attachmentId = request.body?.attachmentId;
  if (!token || !anonKey || typeof attachmentId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attachmentId)) {
    response.status(401).json({ error: "An authenticated attachment is required" });
    return;
  }

  try {
    const userClient = createClient(required("SUPABASE_URL"), anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: authorization } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser(token);
    if (authError || !user) {
      response.status(401).json({ error: "Your sign-in session has expired" });
      return;
    }

    const { data: attachment, error: attachmentError } = await userClient
      .from("attachments")
      .select("filename, original_name, user_id")
      .eq("id", attachmentId)
      .maybeSingle();
    if (attachmentError || !attachment) {
      response.status(404).json({ error: "Attachment not found" });
      return;
    }

    let canDownload = attachment.user_id === user.id;
    if (!canDownload) {
      const { data: taskLinks } = await userClient
        .from("task_attachments")
        .select("task_id")
        .eq("attachment_id", attachmentId);
      if (taskLinks?.length) {
        const { data: tasks } = await userClient
          .from("tasks")
          .select("id")
          .in("id", taskLinks.map(({ task_id }) => task_id));
        canDownload = Boolean(tasks?.length);
      }
    }
    if (!canDownload) {
      const { data: complaintLinks } = await userClient
        .from("complaint_attachments")
        .select("complaint_id")
        .eq("attachment_id", attachmentId);
      if (complaintLinks?.length) {
        const { data: complaints } = await userClient
          .from("complaints")
          .select("id")
          .in("id", complaintLinks.map(({ complaint_id }) => complaint_id));
        canDownload = Boolean(complaints?.length);
      }
    }
    if (!canDownload) {
      response.status(403).json({ error: "You cannot access this attachment" });
      return;
    }

    const url = await signDownloadUrl(attachment.filename, attachment.original_name || attachment.filename);
    response.set("Cache-Control", "private, no-store").json({ url });
  } catch {
    response.status(500).json({ error: "Could not prepare attachment download" });
  }
});

export const createBooksDocumentDownloadUrl = onRequest({
  region: "us-central1",
  cors: true,
  secrets: ["B2_KEY_ID", "B2_APPLICATION_KEY"],
}, async (request, response) => {
  if (request.method !== "POST") {
    response.status(405).json({ error: "POST required" });
    return;
  }

  const authorization = request.header("authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const anonKey = request.header("apikey");
  const documentUrl = request.body?.documentUrl;
  const publicBase = process.env.B2_PUBLIC_URL?.replace(/\/$/, "");
  if (!token || !anonKey || !publicBase || typeof documentUrl !== "string" || !documentUrl.startsWith(`${publicBase}/`)) {
    response.status(401).json({ error: "An authenticated Books document is required" });
    return;
  }

  try {
    const userClient = createClient(required("SUPABASE_URL"), anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: authorization } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser(token);
    if (authError || !user) {
      response.status(401).json({ error: "Your sign-in session has expired" });
      return;
    }

    const [invoiceMatches, receiptMatches, expenseReceiptMatches, scannedReceiptMatches] = await Promise.all([
      userClient.from("books_invoices").select("id").eq("invoice_url", documentUrl).limit(1),
      userClient.from("books_invoices").select("id").eq("receipt_url", documentUrl).limit(1),
      userClient.from("books_expenses").select("id").eq("receipt_url", documentUrl).limit(1),
      userClient.from("books_receipts").select("id").eq("receipt_url", documentUrl).limit(1),
    ]);
    const canDownload = [invoiceMatches, receiptMatches, expenseReceiptMatches, scannedReceiptMatches].some(({ data }) => data?.length);
    if (!canDownload) {
      response.status(403).json({ error: "You cannot access this document" });
      return;
    }

    const storageKey = documentUrl.slice(publicBase.length + 1);
    const url = await signDownloadUrl(storageKey, storageKey);
    response.set("Cache-Control", "private, no-store").json({ url });
  } catch {
    response.status(500).json({ error: "Could not prepare document download" });
  }
});

export const importBankCSV = onRequest({ region: "us-central1", timeoutSeconds: 540, memory: "1GiB", secrets: runtimeSecrets }, async (request, response) => {
  const { value, raw } = jsonBody(request);
  const correlation = correlationId(request, value);
  const payload = value as ImportPayload;
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, stage: "validation", retryable: false, correlationId: correlation, error: "POST required" });
    return;
  }
  let activeStage: Stage = "validation";
  let claimed = false;
  try {
    logStage("validation", correlation, { operation: "import" });
    verifyWebhook(request, raw);
    if (!payload.importId || !payload.organizationId) throw failure("validation", correlation, new Error("importId and organizationId are required"));
    const client = supabase();
    activeStage = "supabase_reads";
    logStage("supabase_reads", correlation, { operation: "import", importId: payload.importId });
    const processing = await client.from("books_bank_imports").update({ status: "processing", error_message: null }).eq("id", payload.importId).eq("organization_id", payload.organizationId).eq("status", "pending").select("currency_code").maybeSingle();
    if (processing.error) throw failure("supabase_reads", correlation, processing.error);
    if (!processing.data) {
      response.json({ ok: true, skipped: true, correlationId: correlation });
      return;
    }
    claimed = true;
    activeStage = "b2";
    const staged = await insertBankRows(payload.importId, payload.organizationId, processing.data.currency_code, await readImportFile(payload));
    activeStage = "receipt_update";
    const { data: skipped, error: finalizeError } = await client.rpc("finalize_books_bank_import", { p_import_id: payload.importId, p_organization_id: payload.organizationId });
    if (finalizeError) throw failure("receipt_update", correlation, finalizeError);
    logStage("receipt_update", correlation, { operation: "import_ready", importId: payload.importId, skipped });
    response.json({ ok: true, rows: staged - Number(skipped), skipped: Number(skipped), correlationId: correlation });
  } catch (error) {
    const failureError = (error as { envelope?: ErrorEnvelope }).envelope ? error as { envelope: ErrorEnvelope } : failure(activeStage, correlation, error);
    if (claimed && payload.importId && payload.organizationId) {
      await supabase().from("books_bank_import_rows").delete().eq("import_id", payload.importId).eq("organization_id", payload.organizationId);
      const failed = await supabase().from("books_bank_imports").update({ status: "failed", error_message: safeError(error) }).eq("id", payload.importId).eq("organization_id", payload.organizationId).eq("status", "processing");
      if (failed.error) logStage("receipt_update", correlation, { operation: "import_failed_update", importId: payload.importId, updateFailed: true });
    }
    response.status(failureError.envelope.retryable ? 500 : 400).json(failureError.envelope);
  }
});

const receiptSecrets = [...runtimeSecrets, "GEMINI_API_KEY"];
const RECEIPT_MODELS = { primary: "gemini-3.1-flash-lite", fallback: "gemini-3.8-flash" };
const SUPPORTED_RECEIPT_CURRENCIES = ["UGX", "USD", "EUR", "GBP", "KES", "TZS", "RWF"];
type DocumentKind = "receipt" | "supplier_invoice" | "sales_invoice";
const DOCUMENT_PROMPTS: Record<DocumentKind, string> = {
  receipt: `Read this receipt. Return the vendor name, the receipt date as YYYY-MM-DD, the ISO 4217 currency code, the subtotal before tax, the tax amount, the tip or service charge, and the final total. Use plain numbers without thousands separators. Use null for any value not clearly printed. Do not guess.`,
  supplier_invoice: `Read this supplier invoice. Return the name of the business that issued it, its invoice number, the invoice date as YYYY-MM-DD, the due date as YYYY-MM-DD, the ISO 4217 currency code, the subtotal before tax, the tax amount, null for the tip, and the total amount due. Use plain numbers without thousands separators. Use null for any value not clearly printed. Do not guess.`,
  sales_invoice: `Read this invoice issued by a business to a customer. Return the name of the customer being billed, not the business that issued it, the invoice number, the invoice date as YYYY-MM-DD, the due date as YYYY-MM-DD, the ISO 4217 currency code, the subtotal before tax, the tax amount, null for the tip, and the total amount due. Use plain numbers without thousands separators. Use null for any value not clearly printed. Do not guess.`,
};
const receiptSchema = {
  type: "OBJECT",
  properties: {
    vendor: { type: "STRING", nullable: true },
    receipt_date: { type: "STRING", nullable: true },
    invoice_number: { type: "STRING", nullable: true },
    due_date: { type: "STRING", nullable: true },
    currency_code: { type: "STRING", nullable: true },
    subtotal: { type: "NUMBER", nullable: true },
    tax_amount: { type: "NUMBER", nullable: true },
    tip_amount: { type: "NUMBER", nullable: true },
    total_amount: { type: "NUMBER", nullable: true },
  },
  required: ["vendor", "receipt_date", "invoice_number", "due_date", "currency_code", "subtotal", "tax_amount", "tip_amount", "total_amount"],
};

type ReceiptExtraction = {
  vendor: string | null;
  receipt_date: string | null;
  invoice_number: string | null;
  due_date: string | null;
  currency_code: string | null;
  subtotal: number | null;
  tax_amount: number | null;
  tip_amount: number | null;
  total_amount: number | null;
};

function receiptMimeType(storageKey: string): string {
  const extension = storageKey.split(".").pop()?.toLowerCase();
  const types: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };
  const mimeType = extension ? types[extension] : undefined;
  if (!mimeType) throw new Error("Receipt must be a JPG, PNG, WEBP, or PDF file");
  return mimeType;
}

async function extractReceipt(model: string, file: Buffer, mimeType: string, kind: DocumentKind): Promise<ReceiptExtraction> {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": required("GEMINI_API_KEY") },
    body: JSON.stringify({
      contents: [{ parts: [{ inline_data: { mime_type: mimeType, data: file.toString("base64") } }, { text: DOCUMENT_PROMPTS[kind] }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: receiptSchema, temperature: 0 },
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`Receipt reading failed with status ${response.status}`);
  const body = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Receipt reading returned no data");
  return JSON.parse(text) as ReceiptExtraction;
}

function isTransientReceiptError(error: unknown): boolean {
  const message = safeError(error);
  return error instanceof TypeError
    || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
    || /status (408|425|429|5\d\d)\b/i.test(message);
}

function receiptProblems(extraction: ReceiptExtraction, kind: DocumentKind): string[] {
  const problems: string[] = [];
  if (!extraction.total_amount || extraction.total_amount <= 0) problems.push("total not found");
  if (!extraction.receipt_date || Number.isNaN(Date.parse(extraction.receipt_date))) problems.push("date not found");
  if (kind !== "receipt" && !extraction.invoice_number?.trim()) problems.push("invoice number not found");
  if (!extraction.currency_code || !SUPPORTED_RECEIPT_CURRENCIES.includes(extraction.currency_code)) problems.push("currency not found");
  if (extraction.subtotal != null && extraction.total_amount != null) {
    const charged = extraction.subtotal + (extraction.tax_amount ?? 0) + (extraction.tip_amount ?? 0);
    const difference = Math.abs(charged - extraction.total_amount);
    if (difference > Math.max(1, extraction.total_amount * 0.005)) problems.push("subtotal, tax and tip do not match total");
  }
  return problems;
}

const RECEIPT_RETRY_DELAYS_SECONDS = [10, 30, 60, 300] as const;
const RECEIPT_RETRY_MESSAGE = "The receipt scanner is busy. Your file is safe and we’re automatically retrying; no need to upload it again.";
const RECEIPT_FAILURE_MESSAGE = "We couldn’t read this document. You can retry reading or enter the details manually.";

async function processReceiptJob(payload: ReceiptPayload, correlation: string): Promise<void> {
  let claimed = false;
  let processingAttempts = 0;
  const claimToken = randomUUID();
  try {
    if (!payload.receiptId || !payload.organizationId) throw new Error("receiptId and organizationId are required");
    const client = supabase();
    const processing = await client
      .from("books_receipts")
      .update({ status: "processing", processing_token: claimToken, error_message: null })
      .eq("id", payload.receiptId)
      .eq("organization_id", payload.organizationId)
      .eq("status", "pending")
      .select("storage_key,document_kind,processing_attempts")
      .maybeSingle();
    if (processing.error) throw processing.error;
    if (!processing.data) return;
    claimed = true;
    processingAttempts = Number(processing.data.processing_attempts ?? 0);

    const storageKey = processing.data.storage_key as string;
    const kind = processing.data.document_kind as DocumentKind;
    const mimeType = receiptMimeType(storageKey);
    const file = await readObject(storageKey);

    let modelUsed = RECEIPT_MODELS.primary;
    let extraction = await extractReceipt(modelUsed, file, mimeType, kind);
    let problems = receiptProblems(extraction, kind);
    if (problems.length) {
      modelUsed = RECEIPT_MODELS.fallback;
      extraction = await extractReceipt(modelUsed, file, mimeType, kind);
      problems = receiptProblems(extraction, kind);
    }

    const dueDate = extraction.due_date && /^\d{4}-\d{2}-\d{2}$/.test(extraction.due_date) && !Number.isNaN(Date.parse(extraction.due_date))
      ? extraction.due_date
      : null;

    const { data: updated, error: updateError } = await client
      .from("books_receipts")
      .update({
        status: "ready",
        processing_token: null,
        next_attempt_at: null,
        error_message: null,
        ocr_total_amount: extraction.total_amount,
        vendor: extraction.vendor,
        receipt_date: extraction.receipt_date,
        invoice_number: kind === "receipt" ? null : extraction.invoice_number?.trim() || null,
        due_date: kind === "receipt" ? null : dueDate,
        currency_code: extraction.currency_code,
        subtotal_amount: extraction.subtotal,
        tax_amount: extraction.tax_amount,
        tip_amount: extraction.tip_amount,
        total_amount: extraction.total_amount,
        model_used: modelUsed,
        validation_notes: problems.length ? `Check before approving: ${problems.join("; ")}.` : null,
      })
      .eq("id", payload.receiptId)
      .eq("organization_id", payload.organizationId)
      .eq("status", "processing")
      .eq("processing_token", claimToken)
      .select("id")
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updated) logStage("receipt_update", correlation, { operation: "ocr_superseded_by_manual_entry", receiptId: payload.receiptId });
  } catch (error) {
    const message = safeError(error);
    logStage("receipt_update", correlation, { operation: "ocr_failed", receiptId: payload.receiptId, error: message });
    if (!claimed || !payload.receiptId || !payload.organizationId) return;

    const retryDelay = isTransientReceiptError(error) && processingAttempts <= RECEIPT_RETRY_DELAYS_SECONDS.length
      ? RECEIPT_RETRY_DELAYS_SECONDS[processingAttempts - 1]
      : null;
    const nextAttemptAt = retryDelay ? new Date(Date.now() + retryDelay * 1000).toISOString() : null;
    const { data: failed, error: updateError } = await supabase()
      .from("books_receipts")
      .update({
        status: retryDelay ? "pending" : "failed",
        processing_token: null,
        retry_task_enqueued: Boolean(retryDelay),
        next_attempt_at: nextAttemptAt,
        error_message: retryDelay ? RECEIPT_RETRY_MESSAGE : RECEIPT_FAILURE_MESSAGE,
      })
      .eq("id", payload.receiptId)
      .eq("organization_id", payload.organizationId)
      .eq("status", "processing")
      .eq("processing_token", claimToken)
      .select("id")
      .maybeSingle();
    if (updateError || !failed) return;
    if (!retryDelay) return;

    try {
      await getFunctions().taskQueue<ReceiptPayload>("processReceiptRetry").enqueue(
        { ...payload, correlationId: correlation },
        { scheduleDelaySeconds: retryDelay },
      );
    } catch (queueError) {
      await supabase().from("books_receipts").update({ retry_task_enqueued: false }).eq("id", payload.receiptId).eq("status", "pending");
      logStage("receipt_update", correlation, { operation: "retry_task_enqueue_failed", receiptId: payload.receiptId, error: safeError(queueError) });
    }
  }
}

export const processReceipt = onRequest({ region: "us-central1", timeoutSeconds: 300, memory: "1GiB", secrets: receiptSecrets }, async (request, response) => {
  const { value, raw } = jsonBody(request);
  const correlation = correlationId(request, value);
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, error: "POST required" });
    return;
  }
  try {
    verifyWebhook(request, raw);
    await processReceiptJob(value as ReceiptPayload, correlation);
    response.status(202).json({ ok: true, correlationId: correlation });
  } catch (error) {
    logStage("validation", correlation, { operation: "receipt_webhook_rejected", error: safeError(error) });
    response.status(400).json({ ok: false, correlationId: correlation, error: "Receipt processing request was not accepted" });
  }
});

export const processReceiptRetry = onTaskDispatched({
  region: "us-central1",
  timeoutSeconds: 300,
  memory: "1GiB",
  secrets: receiptSecrets,
  retryConfig: { maxAttempts: 1 },
}, async (request) => {
  const payload = request.data as ReceiptPayload;
  const correlation = typeof payload.correlationId === "string" ? payload.correlationId : randomUUID();
  await processReceiptJob(payload, correlation);
});

type TicketEmailPayload = { deliveryId?: string };

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]!));

async function createEventTicketPdf(
  tickets: Array<{ ticket_token: string; ticket_number: number; attendee_name: string; attendee_email: string; ticket_type: string }>,
  event: { title: string; starts_at: string; timezone: string; location: string },
  orderNumber: string,
  amount: number,
  currency: string,
): Promise<Buffer> {
  const document = new PDFDocument({ size: "A4", margin: 48 });
  const chunks: Buffer[] = [];
  document.on("data", (chunk: Buffer) => chunks.push(chunk));
  const completed = new Promise<Buffer>((resolve, reject) => {
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
  });
  for (const [index, ticket] of tickets.entries()) {
    if (index > 0) document.addPage();
    document.fontSize(22).fillColor("#172b4d").text(event.title);
    document.moveDown(0.5).fontSize(12).fillColor("#555").text(
      new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short", timeZone: event.timezone }).format(new Date(event.starts_at)),
    );
    document.text(event.location).moveDown(1.2);
    document.fontSize(16).fillColor("#172b4d").text(ticket.ticket_type);
    document.fontSize(11).fillColor("#555").text(`Order ${orderNumber} · Ticket ${ticket.ticket_number} of ${tickets.length}`);
    document.fontSize(10).text(`Order total: ${new Intl.NumberFormat("en", { style: "currency", currency }).format(amount)}`);
    document.moveDown(0.5).text(ticket.attendee_name).text(ticket.attendee_email);
    const qr = await QRCode.toBuffer(ticket.ticket_token, { type: "png", width: 280, margin: 2, errorCorrectionLevel: "H" });
    document.image(qr, { fit: [220, 220], align: "center" });
    document.moveDown(0.5).fontSize(9).text(`Ticket code: ${ticket.ticket_token}`, { align: "center" });
  }
  document.end();
  return completed;
}

export const generateAndSendSpecialEventTickets = onRequest({ region: "us-central1", timeoutSeconds: 120, memory: "512MiB", secrets: runtimeSecrets }, async (request, response) => {
  const { value, raw } = jsonBody(request);
  const correlation = correlationId(request, value);
  const payload = value as TicketEmailPayload;
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, error: "POST required" });
    return;
  }
  const client = supabase();
  try {
    verifyWebhook(request, raw);
    if (!payload.deliveryId) throw new Error("Ticket email delivery ID is required");
    const { data: delivery, error: deliveryError } = await client.from("special_event_ticket_email_deliveries").select("id,booking_id,status").eq("id", payload.deliveryId).single();
    if (deliveryError || !delivery) throw deliveryError || new Error("Ticket email delivery not found");
    if (delivery.status === "sent") {
      response.json({ ok: true, skipped: true, correlationId: correlation });
      return;
    }
    const { data: booking, error: bookingError } = await client.from("special_event_bookings").select("id,event_id,order_number,guest_email,quantity,total_amount,currency,status,payment_status").eq("id", delivery.booking_id).single();
    if (bookingError || !booking) throw bookingError || new Error("Ticket booking not found");
    if (booking.status !== "confirmed" || booking.payment_status !== "paid") throw new Error("Ticket booking is not confirmed and paid");
    const [{ data: tickets, error: ticketsError }, { data: eventData, error: eventDataError }] = await Promise.all([
      client.from("special_event_tickets").select("ticket_token,ticket_number,attendee_name,attendee_email,ticket_type_id").eq("booking_id", booking.id).order("ticket_number"),
      client.from("special_events").select("title,starts_at,timezone,location").eq("id", booking.event_id).single(),
    ]);
    if (ticketsError) throw ticketsError;
    if (eventDataError || !eventData) throw eventDataError || new Error("Ticket event not found");
    const { data: ticketTypes, error: ticketTypesError } = await client.from("special_event_ticket_types").select("id,name").in("id", tickets.map((ticket) => ticket.ticket_type_id));
    if (ticketTypesError) throw ticketTypesError;
    const typeNames = new Map((ticketTypes || []).map((ticketType) => [ticketType.id, ticketType.name]));
    const preparedTickets = tickets.map((ticket) => ({ ...ticket, ticket_type: typeNames.get(ticket.ticket_type_id) || "General Admission" }));
    if (!preparedTickets.length || !booking.guest_email) throw new Error("Ticket email address or tickets are missing");
    const orderTotal = Number(booking.total_amount);
    const bookingCurrency = String(booking.currency).toUpperCase();
    const pdf = await createEventTicketPdf(preparedTickets, eventData, booking.order_number, orderTotal, bookingCurrency);
    const emailResponse = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": required("BREVO_API_KEY"), "content-type": "application/json" },
      body: JSON.stringify({
        sender: { email: process.env.BREVO_SENDER_EMAIL || "billing-test@yourplatform.com", name: process.env.BREVO_SENDER_NAME || "Special Events" },
        to: [{ email: booking.guest_email }],
        subject: `Your tickets for ${eventData.title}`,
        htmlContent: `<p>Your payment is confirmed. Your admission tickets for <strong>${escapeHtml(eventData.title)}</strong> are attached.</p><p>Order ${escapeHtml(booking.order_number)} · ${preparedTickets.length} ticket(s) · Total ${escapeHtml(new Intl.NumberFormat("en", { style: "currency", currency: bookingCurrency }).format(orderTotal))}</p><p>Present one ticket QR code per attendee at the entrance.</p>`,
        attachment: [{ name: `${booking.order_number}-tickets.pdf`, content: pdf.toString("base64") }],
      }),
    });
    if (!emailResponse.ok) throw new Error(`Brevo rejected ticket email (${emailResponse.status}): ${(await emailResponse.text()).slice(0, 1000)}`);
    await client.from("special_event_ticket_email_deliveries").update({ status: "sent", error_message: null, sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", delivery.id);
    response.json({ ok: true, sent: true, correlationId: correlation });
  } catch (error) {
    if (payload.deliveryId) {
      await client.from("special_event_ticket_email_deliveries").update({ status: "failed", error_message: safeError(error), updated_at: new Date().toISOString() }).eq("id", payload.deliveryId);
    }
    response.status(500).json({ ok: false, error: safeError(error), correlationId: correlation });
  }
});

export const generateAndSendInvoicePDF = onRequest({ region: "us-central1", timeoutSeconds: 120, memory: "512MiB", secrets: runtimeSecrets }, async (request, response) => {
  const { value, raw } = jsonBody(request);
  const correlation = correlationId(request, value);
  const payload = value as InvoicePayload;
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, stage: "validation", retryable: false, correlationId: correlation, error: "POST required" });
    return;
  }
  const documentKind = payload.eventType === "invoice.issued" ? "invoice" : "receipt";
  let activeStage: Stage = "validation";
  try {
    logStage("validation", correlation, { operation: "invoice_delivery", documentKind });
    verifyWebhook(request, raw);
    const invoiceId = payload.record?.id;
    const expectedStatus = documentKind === "invoice" ? "sent" : "paid";
    if (!invoiceId || payload.record?.status !== expectedStatus || (documentKind === "receipt" && payload.old_record?.status === "paid")) {
      response.json({ ok: true, skipped: true, correlationId: correlation });
      return;
    }
    activeStage = "supabase_reads";
    logStage("supabase_reads", correlation, { operation: "invoice_delivery", invoiceId });
    const client = supabase();
    const { data: current, error: currentError } = await client.from("books_invoices")
      .select("invoice_storage_key,receipt_storage_key,invoice_delivery_status,receipt_delivery_status,status")
      .eq("id", invoiceId).single();
    if (currentError || !current) throw failure("supabase_reads", correlation, currentError || new Error("Invoice not found"));
    if (documentKind === "receipt" ? current.status !== "paid" : !["sent", "overdue", "paid"].includes(current.status)) {
      response.json({ ok: true, skipped: true, correlationId: correlation });
      return;
    }
    const deliveryStatus = documentKind === "invoice" ? current.invoice_delivery_status : current.receipt_delivery_status;
    if (deliveryStatus === "sent") {
      response.json({ ok: true, invoiceId, skippedEmail: true, correlationId: correlation });
      return;
    }
    activeStage = "pdf";
    const document = await createInvoicePdf(invoiceId, documentKind);
    logStage("pdf", correlation, { invoiceId, organizationId: document.organizationId });
    const existingStorageKey = documentKind === "invoice" ? current.invoice_storage_key : current.receipt_storage_key;
    const storageKey = existingStorageKey || document.fileName;
    if (!existingStorageKey) {
      activeStage = "b2";
      logStage("b2", correlation, { invoiceId, organizationId: document.organizationId, action: "put" });
      await b2().send(new PutObjectCommand({ Bucket: bucket(), Key: storageKey, Body: document.buffer, ContentType: "application/pdf" }));
    } else {
      logStage("b2", correlation, { invoiceId, organizationId: document.organizationId, action: "reuse" });
    }
    const publicUrl = process.env.B2_PUBLIC_URL ? `${process.env.B2_PUBLIC_URL.replace(/\/$/, "")}/${storageKey}` : null;
    const recipients = new Map<string, string>();
    const { data: taskInvoice, error: taskInvoiceError } = await client.from("worker_task_invoices").select("task_id").eq("invoice_id", invoiceId).maybeSingle();
    if (taskInvoiceError) throw taskInvoiceError;
    if (taskInvoice) {
      const { data: task, error: taskError } = await client.from("tasks").select("created_by,assigned_to").eq("id", taskInvoice.task_id).single();
      if (taskError || !task) throw taskError || new Error("Task not found");
      const [{ data: managerProfile, error: managerError }, { data: workerProfile, error: workerError }] = await Promise.all([
        client.from("user_profiles").select("email").eq("user_id", task.created_by).maybeSingle(),
        client.from("user_profiles").select("email").eq("id", task.assigned_to).maybeSingle(),
      ]);
      if (managerError) throw managerError;
      if (workerError) throw workerError;
      if (isValidEmail(managerProfile?.email)) recipients.set(managerProfile.email.trim().toLowerCase(), managerProfile.email.trim());
      if (isValidEmail(workerProfile?.email)) recipients.set(workerProfile.email.trim().toLowerCase(), workerProfile.email.trim());
    } else if (document.recipient) {
      recipients.set(document.recipient.toLowerCase(), document.recipient);
    }
    activeStage = "receipt_update";
    logStage("receipt_update", correlation, { invoiceId, organizationId: document.organizationId, documentKind });
    const timestamp = new Date().toISOString();
    const deliveryColumns = documentKind === "invoice"
      ? { invoice_url: publicUrl, invoice_storage_key: storageKey, invoice_delivery_status: recipients.size ? "queued" : "skipped", invoice_delivery_error: recipients.size ? null : "Invoice PDF stored; registered email address is missing or invalid", invoice_delivery_attempted_at: timestamp }
      : { receipt_url: publicUrl, receipt_storage_key: storageKey, receipt_delivery_status: recipients.size ? "queued" : "skipped", receipt_delivery_error: recipients.size ? null : "Receipt PDF stored; registered email address is missing or invalid", receipt_delivery_attempted_at: timestamp };
    const { error: invoiceUpdateError } = await client.from("books_invoices").update(deliveryColumns).eq("id", invoiceId);
    if (invoiceUpdateError) throw invoiceUpdateError;
    if (documentKind === "receipt" && taskInvoice && publicUrl) {
      const { data: payment, error: paymentError } = await client.from("worker_task_payments").select("hotel_expense_id").eq("task_id", taskInvoice.task_id).maybeSingle();
      if (paymentError) throw paymentError;
      if (payment?.hotel_expense_id) {
        const { error: expenseError } = await client.from("books_expenses").update({ receipt_url: publicUrl }).eq("id", payment.hotel_expense_id);
        if (expenseError) throw expenseError;
      }
    }
    if (!recipients.size) {
      await updateDeliveryAudit(client, correlation, { status: "skipped", sanitized_error: "Registered email address is missing or invalid", sent_at: timestamp, updated_at: timestamp });
      response.json({ ok: true, invoiceId, storageKey, skippedEmail: true, correlationId: correlation });
      return;
    }
    activeStage = "brevo";
    logStage("brevo", correlation, { invoiceId, organizationId: document.organizationId, recipientCount: recipients.size });
    await sendBrevoEmail([...recipients.values()], document.subject, document.buffer, storageKey, document.loyaltySummary, documentKind);
    const sentColumns = documentKind === "invoice"
      ? { invoice_delivery_status: "sent", invoice_delivery_error: null, invoice_delivery_attempted_at: new Date().toISOString() }
      : { receipt_delivery_status: "sent", receipt_delivery_error: null, receipt_delivery_attempted_at: new Date().toISOString() };
    const { error: sentUpdateError } = await client.from("books_invoices").update(sentColumns).eq("id", invoiceId);
    if (sentUpdateError) throw sentUpdateError;
    await updateDeliveryAudit(client, correlation, { status: "sent", sent_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    response.json({ ok: true, invoiceId, storageKey, correlationId: correlation });
  } catch (error) {
    const failureError = (error as { envelope?: ErrorEnvelope }).envelope ? error as { envelope: ErrorEnvelope } : failure(activeStage, correlation, error);
    const client = supabase();
    if (payload.record?.id) {
      const errorColumns = documentKind === "invoice"
        ? { invoice_delivery_status: "failed", invoice_delivery_error: safeError(error), invoice_delivery_attempted_at: new Date().toISOString() }
        : { receipt_delivery_status: "failed", receipt_delivery_error: safeError(error), receipt_delivery_attempted_at: new Date().toISOString() };
      const { error: updateError } = await client.from("books_invoices").update(errorColumns).eq("id", payload.record.id);
      if (updateError) logStage("receipt_update", correlation, { operation: "invoice_failed_update", invoiceId: payload.record.id, updateFailed: true });
    }
    await updateDeliveryAudit(client, correlation, { status: "failed", sanitized_error: safeError(error), updated_at: new Date().toISOString() });
    response.status(failureError.envelope.retryable ? 500 : 400).json(failureError.envelope);
  }
});

const resolveNewsletterTenant = async (organizationId: string) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId)) throw new Error("Hotel newsletter organization identifier is invalid");
  const { data, error } = await supabase().from("hotel_tenant_settings").select("organization_id,display_name")
    .eq("organization_id", organizationId).eq("is_active", true).single();
  if (error) {
    console.error("Hotel newsletter tenant database lookup failed", { organizationId, error: safeError(error) });
    throw new Error("Hotel newsletter tenant lookup failed");
  }
  if (!data) throw new Error("Hotel newsletter is not enabled for this hotel");
  return { organization_id: data.organization_id as string, name: data.display_name as string };
};

const verifyNewsletterProxy = (request: any, body: unknown): boolean => {
  const timestamp = request.get("x-hotel-newsletter-timestamp");
  const signature = request.get("x-hotel-newsletter-signature");
  if (typeof timestamp !== "string" || !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 120_000 || typeof signature !== "string") return false;
  const expected = createHmac("sha256", required("SUPABASE_SERVICE_ROLE_KEY")).update(`${timestamp}.${JSON.stringify(body)}`).digest();
  const provided = Buffer.from(signature, "hex");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
};

const brevoRequest = async (path: string, method: "GET" | "POST" | "PUT", body?: Record<string, unknown>) => {
  const response = await fetch(`https://api.brevo.com/v3${path}`, {
    method,
    headers: { "api-key": required("BREVO_API_KEY"), "content-type": "application/json", accept: "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(`Brevo request failed (${response.status})`);
  return payload || {};
};

const getHotelNewsletterList = async (organizationId: string, hotelName: string) => {
  const client = supabase();
  const claimToken = randomUUID();
  const { data, error } = await client.rpc("claim_hotel_newsletter_list", {
    target_organization_id: organizationId,
    target_claim_token: claimToken,
  });
  if (error) throw error;
  const claim = Array.isArray(data) ? data[0] : data;
  if (claim?.brevo_list_id) return { listId: Number(claim.brevo_list_id) };
  if (!claim?.owns_claim) throw new Error("Hotel newsletter list is being created; retry shortly");
  try {
    const safeHotelName = hotelName.replace(/[<>]/g, "").slice(0, 55) || "Hotel";
    const folder = await brevoRequest("/contacts/folders", "POST", { name: `${safeHotelName} Offers` });
    const folderId = Number(folder.id);
    if (!Number.isInteger(folderId) || folderId < 1) throw new Error("Brevo did not return a folder id");
    const list = await brevoRequest("/contacts/lists", "POST", { name: `${safeHotelName} Newsletter`, folderId });
    const listId = Number(list.id);
    if (!Number.isInteger(listId) || listId < 1) throw new Error("Brevo did not return a list id");
    const { data: completed, error: completeError } = await client.rpc("complete_hotel_newsletter_list", {
      target_organization_id: organizationId,
      target_claim_token: claimToken,
      target_folder_id: folderId,
      target_list_id: listId,
    });
    if (completeError || !completed) throw completeError || new Error("Hotel newsletter list claim expired");
    return { listId };
  } catch (error) {
    await client.rpc("release_hotel_newsletter_list_claim", { target_organization_id: organizationId, target_claim_token: claimToken });
    throw error;
  }
};

export const hotelOffersNewsletter = onRequest({ region: "us-central1", timeoutSeconds: 60, secrets: runtimeSecrets }, async (request, response) => {
  if (request.method !== "POST") { response.status(405).json({ error: "POST required" }); return; }
  const body = request.body as { organizationId?: unknown; operation?: unknown; email?: unknown; consent?: unknown; token?: unknown; unsubscribeUrl?: unknown };
  if (!verifyNewsletterProxy(request, body) || typeof body.organizationId !== "string") { response.status(401).json({ error: "Newsletter request could not be verified" }); return; }
  let tenant: { organization_id: string; name: string };
  try {
    tenant = await resolveNewsletterTenant(body.organizationId);
  } catch (error) {
    console.error("Hotel newsletter tenant could not be resolved", { organizationId: body.organizationId, error: safeError(error) });
    response.status(403).json({ error: error instanceof Error ? error.message : "Hotel newsletter is not enabled for this hotel" });
    return;
  }
  const client = supabase();
  try {
    if (body.operation === "unsubscribe") {
      if (typeof body.token !== "string" || !/^[a-f0-9]{64}$/i.test(body.token)) { response.status(400).json({ error: "Unsubscribe link is invalid" }); return; }
      const tokenHash = createHash("sha256").update(body.token).digest("hex");
      const { data: subscription, error } = await client.from("hotel_newsletter_subscriptions")
        .select("id,email,status").eq("organization_id", tenant.organization_id).eq("unsubscribe_token_hash", tokenHash).maybeSingle();
      if (error) throw error;
      if (!subscription) { response.status(404).json({ error: "Subscription was not found for this hotel" }); return; }
      if (subscription.status !== "unsubscribed") {
        const { data: listData, error: listError } = await client.from("hotel_newsletter_lists")
          .select("brevo_list_id").eq("organization_id", tenant.organization_id).single();
        if (listError) throw listError;
        await brevoRequest(`/contacts/${encodeURIComponent(subscription.email)}`, "PUT", { unlinkListIds: [Number(listData.brevo_list_id)] });
        const { error: updateError } = await client.from("hotel_newsletter_subscriptions").update({ status: "unsubscribed", unsubscribed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", subscription.id);
        if (updateError) throw updateError;
      }
      response.json({ ok: true, unsubscribed: true });
      return;
    }

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (body.consent !== true || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      response.status(400).json({ error: "Enter a valid email and confirm newsletter consent" });
      return;
    }
    if (typeof body.unsubscribeUrl !== "string") { response.status(400).json({ error: "Unsubscribe link is missing" }); return; }
    const unsubscribeUrl = new URL(body.unsubscribeUrl);
    if (unsubscribeUrl.protocol !== "https:" && process.env.NODE_ENV === "production") { response.status(400).json({ error: "Unsubscribe link is invalid" }); return; }
    const { listId } = await getHotelNewsletterList(tenant.organization_id, tenant.name);
    const unsubscribeToken = randomBytes(32).toString("hex");
    const unsubscribeTokenHash = createHash("sha256").update(unsubscribeToken).digest("hex");
    const timestamp = new Date().toISOString();
    const { data: subscription, error: saveError } = await client.from("hotel_newsletter_subscriptions").upsert({
      organization_id: tenant.organization_id,
      email,
      normalized_email: email,
      status: "subscribed",
      consented_at: timestamp,
      unsubscribed_at: null,
      unsubscribe_token_hash: unsubscribeTokenHash,
      updated_at: timestamp,
    }, { onConflict: "organization_id,normalized_email" }).select("id").single();
    if (saveError || !subscription) throw saveError || new Error("Newsletter consent could not be saved");
    try {
      await brevoRequest("/contacts", "POST", { email, listIds: [listId], updateEnabled: true });
    } catch (error) {
      await client.from("hotel_newsletter_subscriptions").update({ status: "unsubscribed", unsubscribed_at: timestamp, updated_at: timestamp }).eq("id", subscription.id);
      throw error;
    }
    try {
      await brevoRequest("/smtp/email", "POST", {
        sender: { email: process.env.BREVO_SENDER_EMAIL || "billing-test@yourplatform.com", name: process.env.BREVO_SENDER_NAME || tenant.name },
        to: [{ email }],
        subject: `You're subscribed to ${tenant.name} offers`,
        htmlContent: `<p>You are subscribed to offers from ${escapeHtml(tenant.name)}.</p><p><a href="${escapeHtml(unsubscribeUrl.toString())}?unsubscribe=${unsubscribeToken}">Unsubscribe from this hotel's offers</a></p>`,
      });
    } catch (error) {
      console.error("Newsletter welcome email could not be sent", { organizationId: tenant.organization_id, error: safeError(error) });
    }
    response.json({ ok: true, unsubscribeToken });
    return;
  } catch (error) {
    console.error("Hotel newsletter request failed", { organizationId: tenant.organization_id, error: safeError(error) });
    response.status(503).json({ error: "Newsletter signup is temporarily unavailable. Please try again." });
    return;
  }
});
