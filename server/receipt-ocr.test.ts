import { describe, expect, it } from "vitest";
import { buildReceiptSegmentPlan, canKeepPartialReceiptResult, mergeOcrResults, type OcrResult } from "../client/src/lib/receipt-ocr";

function result(patch: Partial<OcrResult>): OcrResult {
  return {
    seller_name: "",
    invoice_number: "",
    invoice_date: "",
    random_code: "",
    total_amount: 0,
    confidence: 0,
    items: [],
    ...patch,
  };
}

describe("長憑據分段觀圖析字", () => {
  it("僅對可恢復的上游服務中斷保留已成功的分段結果", () => {
    expect(canKeepPartialReceiptResult("GEMINI_UPSTREAM_UNAVAILABLE")).toBe(true);
    expect(canKeepPartialReceiptResult("GEMINI_GENERATION_CONNECTION")).toBe(true);
    expect(canKeepPartialReceiptResult("GEMINI_QUOTA")).toBe(true);
    expect(canKeepPartialReceiptResult("GEMINI_GENERATION_TIMEOUT")).toBe(false);
    expect(canKeepPartialReceiptResult("AUTH_EXPIRED")).toBe(false);
  });

  it("一般長憑據以兩段重疊降低請求數，僅極長影像才使用頂、中、底三段，普通照片維持單次辨讀", () => {
    expect(buildReceiptSegmentPlan(1200, 900)).toEqual([{ mode: "full", position: "full", sourceY: 0, sourceHeight: 900 }]);

    const segments = buildReceiptSegmentPlan(864, 1257);
    expect(segments.map(segment => segment.position)).toEqual(["top", "bottom"]);
    expect(segments[0].sourceY).toBe(0);
    expect(segments[0].sourceY + segments[0].sourceHeight).toBeGreaterThan(segments[1].sourceY);
    expect(segments[1].sourceY + segments[1].sourceHeight).toBe(1257);

    const extremeSegments = buildReceiptSegmentPlan(800, 2_100);
    expect(extremeSegments.map(segment => segment.position)).toEqual(["top", "middle", "bottom"]);
    expect(extremeSegments[0].sourceY + extremeSegments[0].sourceHeight).toBeGreaterThan(extremeSegments[1].sourceY);
    expect(extremeSegments[1].sourceY + extremeSegments[1].sourceHeight).toBeGreaterThan(extremeSegments[2].sourceY);
    expect(extremeSegments[2].sourceY + extremeSegments[2].sourceHeight).toBe(2_100);
  });

  it("合併分段結果時保留眉批與總額，並依名目、數量、金額移除重疊區域的重複品項", () => {
    const merged = mergeOcrResults([
      result({ seller_name: "全聯", invoice_date: "2026-08-25", confidence: 0.72, items: [{ title: "鮮乳", quantity: 1, unit_price: 89, amount: 89, major: "food", tags: [] }] }),
      result({ confidence: 0.91, items: [{ title: "鮮乳", quantity: 1, unit_price: 89, amount: 89, major: "food", tags: [] }, { title: "培養土", quantity: 2, unit_price: 55, amount: 110, major: "home", tags: [] }] }),
      result({ invoice_number: "AB12345678", total_amount: 4492, items: [{ title: "掃把", quantity: 1, unit_price: 199, amount: 199, major: "home", tags: [] }] }),
    ]);

    expect(merged).toMatchObject({ seller_name: "全聯", invoice_number: "AB12345678", invoice_date: "2026-08-25", total_amount: 4492, confidence: 0.91 });
    expect(merged.items.map(item => item.title)).toEqual(["鮮乳", "培養土", "掃把"]);
  });
});
