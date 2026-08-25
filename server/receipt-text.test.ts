import { describe, expect, it } from "vitest";
import { parseReceiptText } from "../client/src/lib/receipt-text";

describe("手動憑據文字解析", () => {
  it("從常見賣場逐行明細預填眉批、民國歲時、總額與品項", () => {
    const result = parseReceiptText(`全聯福利中心 里里店\n統一發票 AB12345678\n115/08/24\n冷藏鮮乳 2 89 178\n有機青江菜 1 39 39\n合計 217`);

    expect(result).toMatchObject({ seller_name: "全聯福利中心 里里店", invoice_number: "AB12345678", invoice_date: "2026-08-24", total_amount: 217 });
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "冷藏鮮乳", quantity: 2, unit_price: 89, amount: 178, major: "food" }),
      expect.objectContaining({ title: "有機青江菜", amount: 39, major: "food" }),
    ]));
  });

  it("沒有總額列時以可辨讀逐項金額加總，且略過欄位標題與發票資訊", () => {
    const result = parseReceiptText(`森野園藝店\n發票號碼：CD87654321\n品名 數量 單價 金額\n培養土 2 120 240\n小鏟子 1 75 75`);

    expect(result.total_amount).toBe(315);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({ title: "培養土", amount: 240, major: "home" });
  });

  it("能將常見賣場品項分流到饁膳、居業、輿隸、雅趣與雜事", () => {
    const result = parseReceiptText(`日常採買\n冷凍水餃 1 129 129\n垃圾袋 1 89 89\n汽油 1 1000 1000\n尿布 1 399 399\n掛號費 1 150 150\n合計 1767`);

    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "冷凍水餃", major: "food" }),
      expect.objectContaining({ title: "垃圾袋", major: "home" }),
      expect.objectContaining({ title: "汽油", major: "transport" }),
      expect.objectContaining({ title: "尿布", major: "culture" }),
      expect.objectContaining({ title: "掛號費", major: "misc" }),
    ]));
  });
});
