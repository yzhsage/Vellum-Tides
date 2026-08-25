import type { LedgerMajor } from "@shared/ledger";

export type OcrSegmentPosition = "full" | "top" | "middle" | "bottom";
export type OcrMode = "full" | "segment";

export type ReceiptSegmentPlan = {
  mode: OcrMode;
  position: OcrSegmentPosition;
  sourceY: number;
  sourceHeight: number;
};

export type OcrItemResult = {
  title: string;
  quantity: number;
  unit_price: number;
  amount: number;
  major: LedgerMajor | null;
  tags: string[];
};

export type OcrResult = {
  seller_name: string;
  invoice_number: string;
  invoice_date: string;
  random_code: string;
  total_amount: number;
  confidence: number;
  items: OcrItemResult[];
};

const LONG_RECEIPT_MIN_HEIGHT = 1_000;
const LONG_RECEIPT_MIN_RATIO = 1.3;
const SEGMENT_SHARE = 0.43;
const MAX_MERGED_ITEMS = 30;

export function canKeepPartialReceiptResult(code: string | undefined) {
  return code === "GEMINI_UPSTREAM_UNAVAILABLE" || code === "GEMINI_GENERATION_CONNECTION";
}

export function buildReceiptSegmentPlan(width: number, height: number): ReceiptSegmentPlan[] {
  if (width <= 0 || height <= 0 || height < LONG_RECEIPT_MIN_HEIGHT || height / width < LONG_RECEIPT_MIN_RATIO) {
    return [{ mode: "full", position: "full", sourceY: 0, sourceHeight: Math.max(1, height) }];
  }

  const sourceHeight = Math.max(1, Math.round(height * SEGMENT_SHARE));
  const maximumY = Math.max(0, height - sourceHeight);
  const candidateYs = [0, Math.round(maximumY / 2), maximumY];
  const positions: OcrSegmentPosition[] = ["top", "middle", "bottom"];

  return positions.map((position, index) => ({
    mode: "segment",
    position,
    sourceY: candidateYs[index],
    sourceHeight,
  }));
}

function normaliseItemKey(item: OcrItemResult) {
  return [item.title.trim().toLocaleLowerCase(), Math.round(item.quantity || 1), Math.round(item.amount || 0)].join("|");
}

function firstText(results: OcrResult[], key: "seller_name" | "invoice_number" | "invoice_date" | "random_code") {
  return results.map(result => result[key].trim()).find(Boolean) ?? "";
}

export function mergeOcrResults(results: OcrResult[]): OcrResult {
  const uniqueItems = new Map<string, OcrItemResult>();
  for (const result of results) {
    for (const item of result.items) {
      if (!item.title.trim() && item.amount <= 0) continue;
      const key = normaliseItemKey(item);
      if (!uniqueItems.has(key)) uniqueItems.set(key, item);
    }
  }

  return {
    seller_name: firstText(results, "seller_name"),
    invoice_number: firstText(results, "invoice_number"),
    invoice_date: firstText(results, "invoice_date"),
    random_code: firstText(results, "random_code"),
    total_amount: Math.max(0, ...results.map(result => Math.round(result.total_amount || 0))),
    confidence: Math.max(0, ...results.map(result => result.confidence || 0)),
    items: Array.from(uniqueItems.values()).slice(0, MAX_MERGED_ITEMS),
  };
}
