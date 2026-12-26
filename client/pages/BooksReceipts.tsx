import { ChangeEvent, useCallback, useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
import { uploadToB2 } from "../lib/b2Upload";
import { downloadBooksDocument } from "../lib/attachmentDownload";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { useToast } from "../hooks/use-toast";
import { RefreshCw } from "lucide-react";
import { BOOKS_SUPPORTED_CURRENCIES } from "../lib/booksCurrency";

const RECEIPT_FOLDER = "books/receipts";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const POLL_INTERVAL_MS = 5000;
const ALLOWED_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "pdf"];

type DocumentKind = "receipt" | "supplier_invoice" | "sales_invoice";

const DOCUMENT_KINDS: Array<{ value: DocumentKind; label: string }> = [
  { value: "receipt", label: "Receipt" },
  { value: "supplier_invoice", label: "Supplier invoice" },
  { value: "sales_invoice", label: "Sales invoice" },
];

const documentKindLabel = (kind: DocumentKind) => DOCUMENT_KINDS.find((option) => option.value === kind)?.label ?? "Receipt";

type Receipt = {
  id: string;
  file_name: string;
  receipt_url: string;
  status: "pending" | "processing" | "ready" | "failed" | "approved";
  retry_task_enqueued: boolean;
  error_message: string | null;
  invoice_id: string | null;
  linked_invoice: { tax_rate_id: string | null; tax_rate_percentage: number } | { tax_rate_id: string | null; tax_rate_percentage: number }[] | null;
  ocr_total_amount: number | null;
  document_kind: DocumentKind;
  vendor: string | null;
  receipt_date: string | null;
  invoice_number: string | null;
  due_date: string | null;
  currency_code: string | null;
  subtotal_amount: number | null;
  tax_amount: number | null;
  tip_amount: number | null;
  total_amount: number | null;
  validation_notes: string | null;
  created_at: string;
};

type TaxRate = { id: string; name: string; country_code: string; rate_percentage: number; effective_from: string; effective_to: string | null; confirmed_at: string | null };

type ReviewDraft = {
  description: string;
  invoiceNumber: string;
  expenseDate: string;
  dueDate: string;
  currency: string;
  total: string;
  tip: string;
  tax: string;
  taxRateId: string;
  customTaxRate: string;
  vatRecoverable: boolean;
  acceptTotalDifference: boolean;
  totalOverrideReason: string;
};

const sha256Hex = async (file: File) => {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const formatAmount = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });

const todayLocal = () => new Date().toLocaleDateString("en-CA");

const dateNotOnReceipt = (receipt: Receipt) => !(receipt.receipt_date && receipt.receipt_date <= todayLocal());

const roundCents = (value: number) => Math.round(value * 100) / 100;

const ratesCovering = (taxRates: TaxRate[], date: string) =>
  taxRates.filter((rate) => rate.effective_from <= date && (!rate.effective_to || rate.effective_to >= date));

const ratesOn = (taxRates: TaxRate[], date: string) =>
  ratesCovering(taxRates, date).filter((rate) => rate.confirmed_at);

const applicableTaxRateForDraft = (draft: ReviewDraft, taxRates: TaxRate[]) =>
  draft.taxRateId === "custom" || draft.taxRateId === "none"
    ? undefined
    : ratesOn(taxRates, draft.expenseDate).find((rate) => rate.id === draft.taxRateId);

const friendlyReceiptError = (message: string | null) =>
  message && /receipt reading failed|\b(408|425|429|5\d\d)\b/i.test(message)
    ? "We couldn’t read this document. Your file is safe; retry reading or enter the details manually."
    : message || "We couldn’t read this document.";

const fieldLabels = (kind: DocumentKind) => {
  if (kind === "receipt") {
    return { party: "Vendor / description", date: "Date", total: "Total on receipt", subtotal: "Amount before tax (calculated)", notOnDocument: "Date not on receipt", approve: "Approve as expense" };
  }
  if (kind === "supplier_invoice") {
    return { party: "Supplier", date: "Invoice date", total: "Total on invoice", subtotal: "Amount before tax (calculated)", notOnDocument: "Date not on invoice", approve: "Approve as unpaid bill" };
  }
  return { party: "Customer", date: "Issue date", total: "Total on invoice", subtotal: "Subtotal before tax (calculated)", notOnDocument: "Date not on invoice", approve: "Create sales invoice" };
};

const defaultDraft = (receipt: Receipt, baseCurrency: string, taxRates: TaxRate[]): ReviewDraft => {
  const isReceipt = receipt.document_kind === "receipt";
  const tax = receipt.tax_amount ?? 0;
  const tip = isReceipt ? receipt.tip_amount ?? 0 : 0;
  const total = receipt.total_amount ?? (receipt.subtotal_amount != null ? receipt.subtotal_amount + tax + tip : null);
  const expenseDate = dateNotOnReceipt(receipt) ? todayLocal() : receipt.receipt_date ?? todayLocal();
  const defaultRate = ratesOn(taxRates, expenseDate)[0];
  const linkedInvoice = Array.isArray(receipt.linked_invoice) ? receipt.linked_invoice[0] : receipt.linked_invoice;
  return {
    description: receipt.vendor ?? receipt.file_name,
    invoiceNumber: receipt.invoice_number ?? "",
    expenseDate,
    dueDate: receipt.due_date ?? expenseDate,
    currency: receipt.currency_code ?? baseCurrency,
    total: total != null ? String(total) : "",
    tip: isReceipt && receipt.tip_amount != null ? String(receipt.tip_amount) : "",
    tax: receipt.tax_amount != null ? String(receipt.tax_amount) : "",
    taxRateId: receipt.invoice_id ? linkedInvoice?.tax_rate_id ?? (tax > 0 ? "custom" : "none") : tax > 0 && defaultRate ? defaultRate.id : tax > 0 ? "custom" : "none",
    customTaxRate: receipt.invoice_id && linkedInvoice
      ? String(linkedInvoice.tax_rate_percentage)
      : "",
    vatRecoverable: tax > 0,
    acceptTotalDifference: false,
    totalOverrideReason: "",
  };
};

const amountBeforeTax = (draft: ReviewDraft) => roundCents(Number(draft.total || 0) - Number(draft.tax || 0) - Number(draft.tip || 0));

const totalDiffers = (receipt: Receipt, draft: ReviewDraft) => {
  const scannedTotal = receipt.ocr_total_amount ?? receipt.total_amount;
  return scannedTotal != null && Math.abs(Number(draft.total || 0) - scannedTotal) > Math.max(1, scannedTotal * 0.005);
};

const BooksReceipts = ({ organizationId, baseCurrency, taxCountryCode, taxRates, vatRegistered, onApproved, onOpenTaxSettings }: { organizationId: string; baseCurrency: string; taxCountryCode: string; taxRates: TaxRate[]; vatRegistered: boolean; onApproved: () => Promise<void>; onOpenTaxSettings: () => void }) => {
  const { toast } = useToast();
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadKind, setUploadKind] = useState<DocumentKind>("receipt");
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [manualEntryIds, setManualEntryIds] = useState<Set<string>>(new Set());
  const [edits, setEdits] = useState<Record<string, Partial<ReviewDraft>>>({});

  const loadReceipts = useCallback(async () => {
    const { data, error } = await supabase
      .from("books_receipts")
      .select("id,file_name,receipt_url,status,retry_task_enqueued,error_message,document_kind,vendor,receipt_date,invoice_number,due_date,currency_code,subtotal_amount,tax_amount,tip_amount,total_amount,validation_notes,invoice_id,linked_invoice:books_invoices!books_receipts_invoice_id_fkey(tax_rate_id,tax_rate_percentage),ocr_total_amount,created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) {
      toast({ title: "Documents could not load", description: error.message, variant: "destructive" });
    } else {
      setReceipts((data ?? []) as Receipt[]);
    }
    setLoading(false);
  }, [organizationId, toast]);

  useEffect(() => {
    void loadReceipts();
  }, [loadReceipts]);

  const hasActiveReceipt = receipts.some((item) => item.status === "pending" || item.status === "processing");
  useEffect(() => {
    if (!hasActiveReceipt) return;
    const timer = window.setInterval(() => void loadReceipts(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasActiveReceipt, loadReceipts]);

  const uploadReceipt = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (!ALLOWED_EXTENSIONS.includes(extension)) {
      toast({ title: "Choose an image or PDF", description: "Upload a JPG, PNG, WEBP, or PDF file.", variant: "destructive" });
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      toast({ title: "File is too large", description: "Documents must be 5 MB or smaller.", variant: "destructive" });
      return;
    }

    setUploading(true);
    try {
      const { data: userData, error: authError } = await supabase.auth.getUser();
      if (authError || !userData.user) throw new Error("Your session could not be verified. Sign in again and retry.");

      const fileHash = await sha256Hex(file);
      const { data: duplicate, error: duplicateError } = await supabase
        .from("books_receipts")
        .select("file_name,status")
        .eq("organization_id", organizationId)
        .eq("file_sha256", fileHash)
        .neq("status", "failed")
        .limit(1)
        .maybeSingle();
      if (duplicateError) throw duplicateError;
      if (duplicate) {
        toast({ title: "Document already uploaded", description: `${duplicate.file_name} is already in your documents.`, variant: "destructive" });
        return;
      }

      const uploaded = await uploadToB2(file, RECEIPT_FOLDER);
      if (uploaded.error) throw new Error(uploaded.error);

      const { error } = await supabase.from("books_receipts").insert({
        organization_id: organizationId,
        file_name: file.name,
        storage_key: uploaded.filename,
        receipt_url: uploaded.publicUrl,
        file_sha256: fileHash,
        document_kind: uploadKind,
        uploaded_by: userData.user.id,
        status: "pending",
      });
      if (error) {
        if (error.code === "23505") throw new Error("This document was just uploaded. Refresh the list to see it.");
        throw error;
      }

      toast({ title: `${documentKindLabel(uploadKind)} uploaded`, description: "It will appear for review once it has been read." });
      await loadReceipts();
    } catch (error) {
      toast({ title: "Upload failed", description: error instanceof Error ? error.message : "Please try again.", variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  const retryReceipt = async (receipt: Receipt) => {
    setRetryingId(receipt.id);
    try {
      const { error } = await supabase.rpc("retry_books_receipt", { p_receipt_id: receipt.id });
      if (error) {
        toast({ title: "Reading could not be restarted", description: error.message, variant: "destructive" });
        return;
      }
      toast({ title: "Reading restarted", description: "The same file is being processed again. No expense or invoice is created until you approve it." });
      await loadReceipts();
    } catch (error) {
      toast({ title: "Reading could not be restarted", description: error instanceof Error ? error.message : "Please try again.", variant: "destructive" });
    } finally {
      setRetryingId(null);
    }
  };

  const draftFor = (receipt: Receipt): ReviewDraft => ({ ...defaultDraft(receipt, baseCurrency, taxRates), ...edits[receipt.id] });

  const updateDraft = (receipt: Receipt, patch: Partial<ReviewDraft>) => {
    setEdits((current) => ({ ...current, [receipt.id]: { ...current[receipt.id], ...patch } }));
  };

  const saveScannedSalesInvoice = async (receipt: Receipt, saveAsDraft: boolean) => {
    const draft = draftFor(receipt);
    const subtotal = amountBeforeTax(draft);
    const tax = Number(draft.tax || 0);
    const tip = Number(draft.tip || 0);
    if (!draft.description.trim() || !draft.expenseDate || !(subtotal > 0) || !(tax >= 0) || !(tip >= 0)) {
      toast({ title: "Check the invoice details", description: "Enter a customer, issue date, subtotal, and tax of zero or more.", variant: "destructive" });
      return;
    }
    if (!draft.invoiceNumber.trim()) {
      toast({ title: "Enter the invoice number", description: "Sales invoices need their number to be recorded.", variant: "destructive" });
      return;
    }
    if (!draft.dueDate || draft.dueDate < draft.expenseDate) {
      toast({ title: "Check the due date", description: "Enter a due date on or after the issue date.", variant: "destructive" });
      return;
    }
    if (draft.taxRateId === "none" && tax > 0) {
      toast({ title: "Choose how to record the tax", description: "Keep Captured / one-off for this invoice, choose a matching confirmed rate, or set tax to zero only if appropriate.", variant: "destructive" });
      return;
    }
    const customRate = Number(draft.customTaxRate || 0);
    if (draft.taxRateId === "custom" && (!Number.isFinite(customRate) || customRate < 0 || customRate > 100)) {
      toast({ title: "Check the one-off tax rate", description: "Enter a rate from 0% to 100%.", variant: "destructive" });
      return;
    }

    const overrideTotal = draft.acceptTotalDifference && totalDiffers(receipt, draft);
    const selectedRate = applicableTaxRateForDraft(draft, taxRates);
    if (draft.taxRateId !== "custom" && draft.taxRateId !== "none" && !selectedRate) {
      toast({ title: "Tax rates changed", description: "Refresh the document list and select a rate that applies to this invoice date.", variant: "destructive" });
      return;
    }
    setApprovingId(receipt.id);
    const { error } = await supabase.rpc("save_books_scanned_sales_invoice", {
      p_receipt_id: receipt.id,
      p_invoice_number: draft.invoiceNumber.trim(),
      p_customer_name: draft.description.trim(),
      p_issue_date: draft.expenseDate,
      p_due_date: draft.dueDate,
      p_currency_code: draft.currency,
      p_subtotal: subtotal,
      p_tax_amount: tax,
      p_total_amount: Number(draft.total),
      p_tax_rate_id: selectedRate?.id ?? null,
      p_tax_rate_percentage: selectedRate?.rate_percentage ?? (draft.taxRateId === "custom" ? customRate : 0),
      p_total_override: overrideTotal,
      p_total_override_reason: overrideTotal ? draft.totalOverrideReason.trim() : null,
      p_date_not_on_receipt: dateNotOnReceipt(receipt),
      p_save_as_draft: saveAsDraft,
    });
    setApprovingId(null);
    if (error) {
      toast({ title: saveAsDraft ? "Draft could not be saved" : "Invoice could not be approved", description: error.message, variant: "destructive" });
      return;
    }
    toast(saveAsDraft
      ? { title: "Invoice draft saved", description: "Your scanned details and captured tax are saved in Books invoices as a draft." }
      : { title: "Sales invoice approved", description: selectedRate ? "The invoice was saved using the confirmed tax rate." : "The captured tax was saved on this invoice only. Verify it before filing." });
    setManualEntryIds((current) => {
      const next = new Set(current);
      next.delete(receipt.id);
      return next;
    });
    setEdits((current) => {
      const next = { ...current };
      delete next[receipt.id];
      return next;
    });
    await Promise.all([loadReceipts(), onApproved()]);
  };

  const saveManualEntry = async (receipt: Receipt) => {
    const draft = draftFor(receipt);
    const subtotal = amountBeforeTax(draft);
    const tax = Number(draft.tax || 0);
    const tip = Number(draft.tip || 0);
    const total = Number(draft.total || 0);
    if (!draft.description.trim() || !draft.expenseDate || !(subtotal > 0) || !(tax >= 0) || !(tip >= 0) || !(total > 0)) {
      toast({ title: "Check the document details", description: "Enter a name, date, total, and valid tax and tip amounts.", variant: "destructive" });
      return;
    }
    if (receipt.document_kind === "supplier_invoice" && !draft.invoiceNumber.trim()) {
      toast({ title: "Enter the invoice number", description: "Supplier invoices need their number to be recorded.", variant: "destructive" });
      return;
    }
    setApprovingId(receipt.id);
    const { error } = await supabase.rpc("save_books_receipt_manual_entry", {
      p_receipt_id: receipt.id,
      p_vendor: draft.description.trim(),
      p_receipt_date: draft.expenseDate,
      p_invoice_number: draft.invoiceNumber.trim() || null,
      p_due_date: draft.dueDate || null,
      p_currency_code: draft.currency,
      p_subtotal: subtotal,
      p_tax_amount: tax,
      p_tip_amount: tip,
      p_total_amount: total,
    });
    setApprovingId(null);
    if (error) {
      toast({ title: "Manual details could not be saved", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Manual details saved", description: "Review the details, then approve them to create the Books entry." });
    setManualEntryIds((current) => {
      const next = new Set(current);
      next.delete(receipt.id);
      return next;
    });
    await loadReceipts();
  };

  const approve = async (receipt: Receipt) => {
    const draft = draftFor(receipt);
    const kind = receipt.document_kind;
    const amount = amountBeforeTax(draft);
    const tip = Number(draft.tip || 0);
    const tax = Number(draft.tax || 0);
    if (!draft.description.trim() || !draft.expenseDate || !(amount > 0) || !(tip >= 0) || !(tax >= 0)) {
      toast({ title: "Check the document details", description: "Enter a name, a date, an amount above zero, and tax of zero or more.", variant: "destructive" });
      return;
    }
    if (kind !== "receipt" && !draft.invoiceNumber.trim()) {
      toast({ title: "Enter the invoice number", description: "Invoices need their number to be recorded.", variant: "destructive" });
      return;
    }
    if (kind === "sales_invoice" && (!draft.dueDate || draft.dueDate < draft.expenseDate)) {
      toast({ title: "Check the due date", description: "Enter a due date on or after the issue date.", variant: "destructive" });
      return;
    }
    const overrideTotal = draft.acceptTotalDifference && totalDiffers(receipt, draft);
    const overrideReason = overrideTotal ? draft.totalOverrideReason.trim() : null;
    setApprovingId(receipt.id);
    const { error } = kind === "sales_invoice"
      ? await supabase.rpc("approve_books_sales_invoice", {
          p_receipt_id: receipt.id,
          p_invoice_number: draft.invoiceNumber.trim(),
          p_customer_name: draft.description.trim(),
          p_issue_date: draft.expenseDate,
          p_due_date: draft.dueDate,
          p_currency_code: draft.currency,
          p_subtotal: amount,
          p_tax_amount: tax,
          p_tax_rate_id: draft.taxRateId && draft.taxRateId !== "none" ? draft.taxRateId : null,
          p_total_override: overrideTotal,
          p_total_override_reason: overrideReason,
          p_date_not_on_receipt: dateNotOnReceipt(receipt),
        })
      : await supabase.rpc("approve_books_receipt", {
          p_receipt_id: receipt.id,
          p_description: kind === "supplier_invoice" ? `${draft.description.trim()} - Invoice ${draft.invoiceNumber.trim()}` : draft.description.trim(),
          p_expense_date: draft.expenseDate,
          p_currency_code: draft.currency,
          p_amount: roundCents(amount + tip),
          p_tax_amount: tax,
          p_vat_recoverable: vatRegistered && draft.vatRecoverable,
          p_total_override: overrideTotal,
          p_total_override_reason: overrideReason,
          p_date_not_on_receipt: dateNotOnReceipt(receipt),
        });
    setApprovingId(null);
    if (error) {
      toast({ title: `${kind === "sales_invoice" ? "Invoice" : "Document"} could not be approved`, description: error.message, variant: "destructive" });
      return;
    }
    toast(kind === "sales_invoice"
      ? { title: "Sales invoice created", description: "The scanned invoice is now in Books invoices as sent." }
      : kind === "supplier_invoice"
        ? { title: "Unpaid bill recorded", description: "The supplier invoice is recorded as an unpaid expense. Mark it paid in Expenses after you pay it." }
        : { title: "Expense created", description: "The document is now a Books expense and has been posted to the ledger." });
    setEdits((current) => {
      const next = { ...current };
      delete next[receipt.id];
      return next;
    });
    await onApproved();
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Upload document</CardTitle>
          <p className="text-sm text-muted-foreground">Upload a receipt, supplier invoice, or sales invoice as a photo or PDF. It is read automatically; you review it before it is saved to Books.</p>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium" htmlFor="document-kind">Document type</label>
            <select id="document-kind" className="flex h-10 w-full max-w-xs rounded-md border border-input bg-background px-3 text-sm" value={uploadKind} disabled={uploading} onChange={(event) => setUploadKind(event.target.value as DocumentKind)}>
              {DOCUMENT_KINDS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            {uploadKind === "sales_invoice" && <p className="text-xs text-muted-foreground">Sales invoices are saved as sent. Recording payment and sending to the customer stay in the invoice list.</p>}
          </div>
          <Input type="file" accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf" disabled={uploading} onChange={(event) => void uploadReceipt(event)} aria-label="Document file" />
          {uploading && <p className="text-sm text-muted-foreground">Uploading document…</p>}
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b bg-muted/20">
          <CardTitle>Documents</CardTitle>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadReceipts()} disabled={loading}>
            <RefreshCw className="mr-2 h-4 w-4" />Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-4 p-4">
          {receipts.length === 0 && <p className="text-sm text-muted-foreground">{loading ? "Loading documents…" : "No documents uploaded yet."}</p>}
          {receipts.map((receipt) => {
            const draft = draftFor(receipt);
            const isReady = receipt.status === "ready";
            const kind = receipt.document_kind;
            const labels = fieldLabels(kind);
            const isInvoice = kind !== "receipt";
            const dateRates = ratesCovering(taxRates, draft.expenseDate);
            const applicableRates = dateRates.filter((rate) => rate.confirmed_at);
            const hasTax = Number(draft.tax || 0) > 0;
            const nextConfirmedRate = taxRates.filter((rate) => rate.confirmed_at && rate.effective_from > draft.expenseDate).sort((left, right) => left.effective_from.localeCompare(right.effective_from))[0];
            return (
              <div key={receipt.id} className="space-y-3 rounded-md border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-medium">{receipt.file_name}</p>
                    <p className="text-xs text-muted-foreground">{documentKindLabel(kind)} · uploaded {new Date(receipt.created_at).toLocaleString("en-GB")}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={receipt.status === "failed" ? "destructive" : receipt.status === "ready" || receipt.status === "approved" ? "default" : "outline"}>{receipt.status === "processing" ? "Scanning…" : receipt.status === "pending" && receipt.retry_task_enqueued ? "Retrying automatically…" : receipt.status === "pending" ? "Scanning…" : receipt.status}</Badge>
                    <Button type="button" variant="ghost" size="sm" onClick={() => void downloadBooksDocument(receipt.receipt_url)}>View file</Button>
                  </div>
                </div>

                {(receipt.status === "pending" || receipt.status === "processing") && <div className="space-y-2"><p role="status" className="text-sm text-muted-foreground">{receipt.error_message ? friendlyReceiptError(receipt.error_message) : "Scanning document…"}</p>{!manualEntryIds.has(receipt.id) && <Button type="button" variant="outline" size="sm" onClick={() => setManualEntryIds((current) => new Set(current).add(receipt.id))}>Enter details manually</Button>}</div>}
                {receipt.status === "failed" && <div className="space-y-2"><p className="text-sm text-destructive">{friendlyReceiptError(receipt.error_message)}</p><p className="text-xs text-muted-foreground">Your file is safe, and no accounting entry has been created.</p><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" size="sm" disabled={retryingId !== null} onClick={() => void retryReceipt(receipt)}>{retryingId === receipt.id ? "Restarting…" : "Retry reading"}</Button>{!manualEntryIds.has(receipt.id) && <Button type="button" variant="outline" size="sm" onClick={() => setManualEntryIds((current) => new Set(current).add(receipt.id))}>Enter details manually</Button>}</div></div>}
                {receipt.status === "approved" && <p className="text-sm text-muted-foreground">{kind === "sales_invoice" ? "Approved and saved as a sales invoice." : "Approved and recorded as an expense."}</p>}
                {receipt.validation_notes && isReady && <p className="text-sm text-amber-700">{receipt.validation_notes}</p>}

                {receipt.invoice_id && receipt.status === "ready" && <p className="text-sm text-muted-foreground">Draft saved in Books invoices. Continue editing or approve it here.</p>}

                {(isReady || manualEntryIds.has(receipt.id)) && (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-8">
                    <div className="flex justify-end lg:col-span-8">{manualEntryIds.has(receipt.id) && !isReady && <Button type="button" variant="ghost" size="sm" onClick={() => setManualEntryIds((current) => { const next = new Set(current); next.delete(receipt.id); return next; })}>Close manual entry</Button>}</div>
                    <div className="space-y-1 lg:col-span-2">
                      <label className="text-xs font-medium" htmlFor={`receipt-description-${receipt.id}`}>{labels.party}</label>
                      <Input id={`receipt-description-${receipt.id}`} value={draft.description} onChange={(event) => updateDraft(receipt, { description: event.target.value })} />
                    </div>
                    {isInvoice && (
                      <div className="space-y-1">
                        <label className="text-xs font-medium" htmlFor={`receipt-invoice-number-${receipt.id}`}>Invoice number</label>
                        <Input id={`receipt-invoice-number-${receipt.id}`} value={draft.invoiceNumber} onChange={(event) => updateDraft(receipt, { invoiceNumber: event.target.value })} />
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor={`receipt-date-${receipt.id}`}>{labels.date}</label>
                      <Input id={`receipt-date-${receipt.id}`} type="date" value={draft.expenseDate} onChange={(event) => updateDraft(receipt, { expenseDate: event.target.value })} />
                      {dateNotOnReceipt(receipt) && <p className="text-xs text-amber-700">{labels.notOnDocument}</p>}
                    </div>
                    {kind === "sales_invoice" && (
                      <div className="space-y-1">
                        <label className="text-xs font-medium" htmlFor={`receipt-due-${receipt.id}`}>Due date</label>
                        <Input id={`receipt-due-${receipt.id}`} type="date" value={draft.dueDate} onChange={(event) => updateDraft(receipt, { dueDate: event.target.value })} />
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor={`receipt-currency-${receipt.id}`}>Currency</label>
                      <select id={`receipt-currency-${receipt.id}`} className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={draft.currency} onChange={(event) => updateDraft(receipt, { currency: event.target.value })}>
                        {BOOKS_SUPPORTED_CURRENCIES.map((code) => <option key={code} value={code}>{code}</option>)}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor={`receipt-total-${receipt.id}`}>{labels.total}</label>
                      <Input id={`receipt-total-${receipt.id}`} type="number" min="0" step="0.01" value={draft.total} onChange={(event) => updateDraft(receipt, { total: event.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor={`receipt-tax-${receipt.id}`}>Tax</label>
                      <Input id={`receipt-tax-${receipt.id}`} type="number" min="0" step="0.01" value={draft.tax} onChange={(event) => updateDraft(receipt, { tax: event.target.value })} />
                    </div>
                    {kind === "sales_invoice" && (
                      <div className="space-y-1">
                        <label className="text-xs font-medium" htmlFor={`receipt-tax-rate-${receipt.id}`}>Tax rate</label>
                        <select id={`receipt-tax-rate-${receipt.id}`} className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={draft.taxRateId} onChange={(event) => updateDraft(receipt, { taxRateId: event.target.value })}>
                          <option value="custom">Captured / one-off for this invoice</option>
                          <option value="none">No tax</option>
                          {applicableRates.map((rate) => <option key={rate.id} value={rate.id}>{rate.name} ({rate.rate_percentage}%)</option>)}
                        </select>
                        {draft.taxRateId === "custom" && <div className="space-y-1"><label className="text-xs font-medium" htmlFor={`receipt-custom-tax-rate-${receipt.id}`}>One-off rate (%) · optional</label><Input id={`receipt-custom-tax-rate-${receipt.id}`} type="number" min="0" max="100" step="0.0001" value={draft.customTaxRate} onChange={(event) => updateDraft(receipt, { customTaxRate: event.target.value })} /><p className="text-xs text-muted-foreground">Enter the rate if known. The captured tax amount is saved as entered and this does not change Tax settings.</p></div>}
                        {hasTax && applicableRates.length === 0 && <div role="status" className="space-y-1 text-xs text-amber-800"><p>{dateRates.length > 0 ? "A rate covers this date but is not confirmed." : `No confirmed ${taxCountryCode} rate covers ${draft.expenseDate}.${nextConfirmedRate ? ` The next confirmed rate starts ${nextConfirmedRate.effective_from}.` : " No later confirmed rate is configured."}`} You can use the captured tax or enter a one-off rate for this invoice, save it as a draft, or approve it as captured after review.</p><Button type="button" variant="link" size="sm" className="h-auto p-0 text-amber-900" onClick={onOpenTaxSettings}>Fix in Tax Settings</Button></div>}
                      </div>
                    )}
                    {kind === "receipt" && (
                      <div className="space-y-1">
                        <label className="text-xs font-medium" htmlFor={`receipt-tip-${receipt.id}`}>Tip / service charge</label>
                        <Input id={`receipt-tip-${receipt.id}`} type="number" min="0" step="0.01" value={draft.tip} onChange={(event) => updateDraft(receipt, { tip: event.target.value })} />
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor={`receipt-amount-${receipt.id}`}>{labels.subtotal}</label>
                      <Input id={`receipt-amount-${receipt.id}`} value={String(amountBeforeTax(draft))} readOnly />
                    </div>
                    <div className="flex flex-wrap items-end justify-between gap-3 lg:col-span-8">
                      <div className="space-y-2">
                        {(receipt.ocr_total_amount ?? receipt.total_amount) != null && (
                          <p className="text-sm text-muted-foreground">Read as {formatAmount(receipt.ocr_total_amount ?? receipt.total_amount!)} {receipt.currency_code}</p>
                        )}
                        {totalDiffers(receipt, draft) && (
                          <div className="space-y-2">
                            <label className="flex items-center gap-2 text-sm text-amber-700">
                              <input type="checkbox" checked={draft.acceptTotalDifference} onChange={(event) => updateDraft(receipt, { acceptTotalDifference: event.target.checked })} />
                              Approve even though the total differs from the document
                            </label>
                            {draft.acceptTotalDifference && (
                              <Input aria-label="Reason for approving a different total" placeholder="Reason, e.g. OCR misread the total; checked against paper" maxLength={200} value={draft.totalOverrideReason} onChange={(event) => updateDraft(receipt, { totalOverrideReason: event.target.value })} />
                            )}
                          </div>
                        )}
                        {vatRegistered && kind !== "sales_invoice" && (
                          <label className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={draft.vatRecoverable} onChange={(event) => updateDraft(receipt, { vatRecoverable: event.target.checked })} />
                            Tax is recoverable input VAT
                          </label>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {kind === "sales_invoice" && <Button type="button" variant="outline" onClick={() => void saveScannedSalesInvoice(receipt, true)} disabled={approvingId === receipt.id}>{approvingId === receipt.id ? "Saving…" : "Save as draft"}</Button>}
                        {manualEntryIds.has(receipt.id) && kind !== "sales_invoice" && <Button type="button" variant="outline" onClick={() => void saveManualEntry(receipt)} disabled={approvingId === receipt.id}>{approvingId === receipt.id ? "Saving…" : "Save details"}</Button>}
                        {(isReady || kind === "sales_invoice") && <Button type="button" onClick={() => kind === "sales_invoice" ? void saveScannedSalesInvoice(receipt, false) : void approve(receipt)} disabled={approvingId === receipt.id || (totalDiffers(receipt, draft) && (!draft.acceptTotalDifference || !draft.totalOverrideReason.trim()))}>
                          {approvingId === receipt.id ? "Saving…" : kind === "sales_invoice" && draft.taxRateId === "custom" && hasTax ? "Approve as captured" : labels.approve}
                        </Button>}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
};

export default BooksReceipts;
