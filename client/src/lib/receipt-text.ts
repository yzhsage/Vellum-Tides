import type { LedgerMajor } from "@shared/ledger";
import type { OcrItemResult, OcrResult } from "@/lib/receipt-ocr";

const ITEM_LIMIT = 30;
const METADATA_LINE = /(?:統一發票|發票號碼|隨機碼|載具|買受人|營業人|統編|交易日期|交易時間|品名|數量|單價|金額|折扣|小計|找零|應付|實付|總計|合計|total)/i;
const TOTAL_LINE = /(?:總計|合計|總額|應付|實付|付款金額|消費金額|total)\s*[:：]?\s*\$?\s*([\d,]+)(?:\D*)$/i;
const RECEIPT_NUMBER = /\b([A-Za-z]{2})\s*[- ]?\s*(\d{8})\b/;
const ROC_DATE = /(?:民國\s*)?(\d{2,3})\s*[年\/.\-]\s*(\d{1,2})\s*(?:月\s*|[\/.\-])\s*(\d{1,2})\s*日?/;
const ISO_DATE = /\b(20\d{2})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{1,2})\b/;
const RANDOM_CODE = /(?:隨機碼|隨機數|驗證碼)\s*[:：]?\s*(\d{4})/;

function asMoney(value: string) {
  return Math.max(0, Math.round(Number(value.replace(/,/g, "")) || 0));
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function parseDate(text: string) {
  const iso = text.match(ISO_DATE);
  if (iso) return `${iso[1]}-${pad(Number(iso[2]))}-${pad(Number(iso[3]))}`;
  const roc = text.match(ROC_DATE);
  if (!roc) return "";
  const year = Number(roc[1]);
  const westernYear = year < 1911 ? year + 1911 : year;
  return `${westernYear}-${pad(Number(roc[2]))}-${pad(Number(roc[3]))}`;
}

function inferMajor(title: string): LedgerMajor | null {
  const normalised = title.toLocaleLowerCase();
  if (/(?:飯|麵|米|菜|蔬|菇|豆|瓜|肉|雞|豬|牛|羊|魚|蝦|蟹|貝|蛋|奶|乳|豆腐|飲|茶|咖啡|果|餅|麵包|吐司|麥片|穀|食|便當|零食|冷凍|熟食|醬|鹽|糖|醋|食用油|調味|咖哩|湯|酒)/.test(normalised)) return "food";
  if (/(?:衛生|清潔|洗衣|洗碗|廁紙|紙巾|濕巾|垃圾袋|保鮮|燈泡|電池|收納|家具|家電|家飾|培養土|盆栽土|盆栽|園藝|植栽|肥料|種子|花器|寵物|抹布|拖把|掃把|牙刷|牙膏|洗髮|沐浴|除濕|驅蟲|五金|工具)/.test(normalised)) return "home";
  if (/(?:汽油|加油|停車|車票|捷運|公車|客運|火車|高鐵|計程|叫車|輪胎|保養|洗車|機油|充電)/.test(normalised)) return "transport";
  if (/(?:繪本|童書|玩具|課程|學費|補習|才藝|電影|展覽|旅遊|住宿|文具|遊戲|運動|露營|手作|相機|門票|尿布|嬰兒|幼兒)/.test(normalised)) return "culture";
  if (/(?:藥|醫|診|掛號|保險|禮金|紅包|手續費|帳單|稅金)/.test(normalised)) return "misc";
  return null;
}

function cleanTitle(value: string) {
  return value
    .replace(/^\s*(?:\d{1,5}[\s.、]*)+/, "")
    .replace(/[x×]\s*$/i, "")
    .replace(/[：:|]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function parseItem(line: string): OcrItemResult | null {
  if (METADATA_LINE.test(line)) return null;
  const numberMatches = Array.from(line.matchAll(/(?:^|\s|\$)(\d{1,3}(?:,\d{3})*|\d+)(?=\s|$|元|\*)/g));
  if (!numberMatches.length) return null;
  const firstNumber = numberMatches[0];
  const title = cleanTitle(line.slice(0, firstNumber.index).replace(/[\-*]+$/, ""));
  const amount = asMoney(numberMatches[numberMatches.length - 1][1]);
  if (title.length < 2 || amount <= 0 || title.length > 72) return null;
  const values = numberMatches.map(match => asMoney(match[1]));
  const quantity = values.length >= 3 && values[values.length - 3] > 0 && values[values.length - 3] <= 99 ? values[values.length - 3] : 1;
  const unitPrice = values.length >= 2 ? values[values.length - 2] : amount;
  return { title, quantity, unit_price: unitPrice || Math.round(amount / quantity), amount, major: inferMajor(title), tags: [] };
}

function findSeller(lines: string[]) {
  return lines.find((line, index) => {
    if (index > 5 || line.length < 3 || line.length > 64 || /\d{4,}/.test(line) || METADATA_LINE.test(line)) return false;
    return /(?:全聯|家樂福|好市多|大潤發|美廉社|便利|超商|市場|量販|商店|店$)/.test(line) || index === 0;
  }) ?? "";
}

export function parseReceiptText(source: string): OcrResult {
  const lines = source
    .replace(/\r/g, "")
    .split("\n")
    .map(line => line.replace(/\t/g, " ").replace(/\s{2,}/g, " ").trim())
    .filter(Boolean);
  const allText = lines.join("\n");
  const receiptMatch = allText.match(RECEIPT_NUMBER);
  const totalCandidates = lines.map(line => line.match(TOTAL_LINE)?.[1]).filter((value): value is string => Boolean(value));
  const items = lines.map(parseItem).filter((item): item is OcrItemResult => Boolean(item)).filter((item, index, all) => all.findIndex(candidate => candidate.title === item.title && candidate.amount === item.amount) === index).slice(0, ITEM_LIMIT);
  const totalAmount = totalCandidates.length ? asMoney(totalCandidates[totalCandidates.length - 1]) : items.reduce((sum, item) => sum + item.amount, 0);
  const invoiceDate = lines.map(parseDate).find(Boolean) ?? "";
  const randomCode = allText.match(RANDOM_CODE)?.[1] ?? "";
  const detailsFound = [findSeller(lines), receiptMatch, invoiceDate, totalAmount, items.length].filter(Boolean).length;
  return {
    seller_name: findSeller(lines),
    invoice_number: receiptMatch ? `${receiptMatch[1].toUpperCase()}${receiptMatch[2]}` : "",
    invoice_date: invoiceDate,
    random_code: randomCode,
    total_amount: totalAmount,
    confidence: items.length ? Math.min(0.9, 0.52 + items.length * 0.06) : detailsFound ? 0.4 : 0,
    items,
  };
}
