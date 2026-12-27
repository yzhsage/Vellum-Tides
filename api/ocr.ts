type RequestLike = { method?: string; body?: unknown };
type ResponseLike = { status: (statusCode: number) => ResponseLike; json: (body: unknown) => void; setHeader: (name: string, value: string) => void };
type OcrMode = "full" | "segment";
type OcrSegmentPosition = "top" | "middle" | "bottom";

export const config = { maxDuration: 60 };

type OcrErrorCode =
  | "METHOD_NOT_ALLOWED"
  | "INVALID_INPUT"
  | "SUPABASE_CONFIG"
  | "AUTH_EXPIRED"
  | "AUTH_FORBIDDEN"
  | "GEMINI_CONFIG"
  | "GEMINI_MODEL_UNAVAILABLE"
  | "GEMINI_MODEL_CATALOG_UNAVAILABLE"
  | "GEMINI_CATALOG_TIMEOUT"
  | "GEMINI_CATALOG_CONNECTION"
  | "GEMINI_AUTH"
  | "GEMINI_QUOTA"
  | "GEMINI_GENERATION_TIMEOUT"
  | "GEMINI_GENERATION_CONNECTION"
  | "GEMINI_UPSTREAM_UNAVAILABLE"
  | "GEMINI_REQUEST_REJECTED"
  | "OCR_RESULT_INVALID"
  | "OCR_PAYLOAD_TOO_LARGE"
  | "OCR_INTERNAL_ERROR";

const majors = new Set(["food", "home", "transport", "culture", "misc", "salary", "gain", "windfall"]);
const imageDataUrlPattern = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const geminiModelPriority = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"] as const;
const allowedUserIds = new Set(["f4eadea9-c5d4-476a-9996-cc9591a6d43e", "9108138a-e103-435b-a0c0-643e3af400ec"]);
const MAX_SAFE_IMAGE_DATA_URL_LENGTH = 1_800_000;
const MAX_OCR_ITEMS = 30;
const MAX_SEGMENT_OCR_ITEMS = 10;
const GEMINI_CATALOG_TIMEOUT_MS = 12_000;
const GEMINI_GENERATION_TIMEOUT_MS = 52_000;
const GEMINI_SEGMENT_TIMEOUT_MS = 44_000;
const GEMINI_UPSTREAM_RETRY_DELAY_MS = 700;

class GeminiTransportError extends Error {
  constructor(readonly reason: "timeout" | "connection") {
    super(reason === "timeout" ? "Gemini request timed out" : "Gemini connection failed");
    this.name = "GeminiTransportError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseRequestBody(value: unknown) {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return asRecord(value);
}

function cleanTags(value: unknown) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((tag): tag is string => typeof tag === "string").map(tag => tag.trim().replace(/^#+/, "")).filter(Boolean).map(tag => `#${tag.toLowerCase()}`))).slice(0, 12);
}

function validateResult(value: unknown, maxItems = MAX_OCR_ITEMS) {
  const invoice = asRecord(value);
  if (!invoice || !Array.isArray(invoice.items)) return null;
  return {
    seller_name: typeof invoice.seller_name === "string" ? invoice.seller_name.trim() : "",
    invoice_number: typeof invoice.invoice_number === "string" ? invoice.invoice_number.trim().toUpperCase() : "",
    invoice_date: typeof invoice.invoice_date === "string" ? invoice.invoice_date : "",
    random_code: typeof invoice.random_code === "string" ? invoice.random_code.trim() : "",
    total_amount: Math.max(0, Math.round(Number(invoice.total_amount) || 0)),
    confidence: Math.max(0, Math.min(1, Number(invoice.confidence) || 0)),
    items: invoice.items
      .map(asRecord)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map(item => ({
        title: typeof item.title === "string" ? item.title.trim() : typeof item.name === "string" ? item.name.trim() : "",
        quantity: Math.max(1, Number(item.quantity) || 1),
        amount: Math.max(0, Math.round(Number(item.amount) || 0)),
        unit_price: Math.max(0, Math.round(Number(item.unit_price) || (Number(item.amount) || 0) / Math.max(1, Number(item.quantity) || 1))),
        major: typeof item.major === "string" && majors.has(item.major) ? item.major : null,
        tags: cleanTags(item.tags),
      }))
      .filter(item => item.title || item.amount > 0)
      .slice(0, maxItems),
  };
}

function modelJson(text: string) {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const objectText = stripped.match(/\{[\s\S]*\}/)?.[0] ?? stripped;
  try {
    return JSON.parse(objectText);
  } catch {
    return null;
  }
}

function send(res: ResponseLike, status: number, body: unknown) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json(body);
}

function sendError(res: ResponseLike, status: number, code: OcrErrorCode, message: string) {
  return send(res, status, { code, message });
}

function geminiFailure(res: ResponseLike, status: number) {
  if (status === 404) return sendError(res, 502, "GEMINI_MODEL_UNAVAILABLE", "觀圖析字暫無可用模型。請確認 GEMINI_API_KEY 已啟用 Generative Language API 與可用模型權限。");
  if (status === 401 || status === 403) return sendError(res, 502, "GEMINI_AUTH", "觀圖析字金鑰無法取得模型使用權限，請檢查 Vercel 的 GEMINI_API_KEY 設定。");
  if (status === 429) return sendError(res, 502, "GEMINI_QUOTA", "觀圖析字服務目前額度已滿，請稍後再試或改用手動憑據。");
  if (status >= 500 || status === 0) return sendError(res, 502, "GEMINI_UPSTREAM_UNAVAILABLE", "觀圖析字服務暫時無法回應，請稍後再試或改用手動憑據。");
  return sendError(res, 502, "GEMINI_REQUEST_REJECTED", `觀圖析字服務拒絕此次請求（${status}），請換一張清晰且完整的憑據照片再試。`);
}

function geminiCatalogFailure(res: ResponseLike, status: number, reason?: "timeout" | "connection") {
  if (reason === "timeout") return sendError(res, 502, "GEMINI_CATALOG_TIMEOUT", "觀圖析字在讀取可用模型清單時逾時。請稍後再試；照片尚未送入辨讀。");
  if (reason === "connection") return sendError(res, 502, "GEMINI_CATALOG_CONNECTION", "觀圖析字在讀取可用模型清單時無法連線。請稍後再試；照片尚未送入辨讀。");
  if (status === 401 || status === 403) return sendError(res, 502, "GEMINI_AUTH", "觀圖析字金鑰無法讀取模型清單，請檢查 Vercel 的 GEMINI_API_KEY 權限。");
  if (status === 429) return sendError(res, 502, "GEMINI_QUOTA", "觀圖析字服務目前額度已滿，請稍後再試或改用手動憑據。");
  if (status >= 500 || status === 0) return sendError(res, 502, "GEMINI_UPSTREAM_UNAVAILABLE", "觀圖析字服務暫時無法讀取模型清單，請稍後再試或改用手動憑據。");
  return sendError(res, 502, "GEMINI_MODEL_CATALOG_UNAVAILABLE", `觀圖析字服務無法讀取可用模型清單（${status}）。請確認 GEMINI_API_KEY 所屬專案已啟用 Generative Language API，且該金鑰允許使用 Gemini API。`);
}

async function fetchGemini(input: string, init: RequestInit, timeoutMs: number) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch {
    throw new GeminiTransportError(controller.signal.aborted ? "timeout" : "connection");
  } finally {
    clearTimeout(timeout);
  }
}

function pause(milliseconds: number) {
  return new Promise<void>(resolve => setTimeout(resolve, milliseconds));
}

function availableGeminiModels(value: unknown) {
  const payload = asRecord(value);
  const models = Array.isArray(payload?.models) ? payload.models.map(asRecord).filter((model): model is Record<string, unknown> => Boolean(model)) : [];
  const visibleModels = models
    .filter(model => Array.isArray(model.supportedGenerationMethods) && model.supportedGenerationMethods.includes("generateContent"))
    .map(model => typeof model.name === "string" ? model.name.replace(/^models\//, "") : "")
    .filter(name => /^gemini-/.test(name) && !/^gemini-(?:1|2\.0)-/.test(name) && !/(?:-image|live|tts|audio|embedding|computer)/.test(name));
  const visibleSet = new Set(visibleModels);
  const preferred = geminiModelPriority.filter(model => visibleSet.has(model));
  const additionalModels = visibleModels.filter(model => !preferred.includes(model as typeof preferred[number]));
  return [...preferred, ...additionalModels];
}

async function resolveGeminiModels(geminiKey: string) {
  try {
    const response = await fetchGemini(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`, { method: "GET" }, GEMINI_CATALOG_TIMEOUT_MS);
    if (!response.ok) return { models: [] as string[], status: response.status };
    const discovered = availableGeminiModels(JSON.parse(await response.text()));
    return { models: discovered, status: 200 };
  } catch (error) {
    return { models: [] as string[], status: 0, reason: error instanceof GeminiTransportError ? error.reason : "connection" as const };
  }
}

function ocrRequestDetails(body: Record<string, unknown> | null) {
  const mode: OcrMode = body?.mode === "segment" ? "segment" : "full";
  const segmentPosition: OcrSegmentPosition = body?.segmentPosition === "top" || body?.segmentPosition === "middle" || body?.segmentPosition === "bottom" ? body.segmentPosition : "top";
  const positionLabel: Record<OcrSegmentPosition, string> = { top: "頂端", middle: "中段", bottom: "底端" };
  const maxItems = mode === "segment" ? MAX_SEGMENT_OCR_ITEMS : MAX_OCR_ITEMS;
  const maxOutputTokens = mode === "segment" ? 1024 : 2048;
  const timeoutMs = mode === "segment" ? GEMINI_SEGMENT_TIMEOUT_MS : GEMINI_GENERATION_TIMEOUT_MS;
  const prompt = mode === "segment"
    ? `請辨讀這張台灣消費憑據的${positionLabel[segmentPosition]}分段，只回覆精簡 JSON，不要 markdown 或說明。這是同一張長憑據的其中一段；只摘錄本段真正看得到的文字，不要推測畫面外的內容。欄位：seller_name、invoice_number、invoice_date（YYYY-MM-DD）、random_code、total_amount、confidence（0 到 1）、items。若本段看得到商店、日期、發票資訊或總額才填入，否則使用空字串或 0。逐行擷取本段品項，items 至多 ${maxItems} 項，每項只含 title、quantity、amount、major（僅 food、home、transport、culture、misc、salary、gain、windfall 之一或 null）。不要輸出 unit_price、tags、原始文字、解釋或計算過程；看不清的欄位使用空字串、0 或 null。`
    : `請辨讀這張台灣消費憑據，只回覆精簡 JSON，不要 markdown 或說明。欄位：seller_name、invoice_number、invoice_date（YYYY-MM-DD）、random_code、total_amount、confidence（0 到 1）、items。這可能是很長的賣場明細；先完整辨讀商店、日期、發票資訊與總額，再逐行擷取品項。items 至多 ${maxItems} 項，每項只含 title、quantity、amount、major（僅 food、home、transport、culture、misc、salary、gain、windfall 之一或 null）。不要輸出 unit_price、tags、原始文字、解釋或計算過程；看不清的欄位使用空字串、0 或 null。`;
  return { mode, maxItems, maxOutputTokens, timeoutMs, prompt };
}

export default async function handler(req: RequestLike, res: ResponseLike) {
  if (req.method !== "POST") return sendError(res, 405, "METHOD_NOT_ALLOWED", "只接受 POST 請求。");

  try {
    const body = parseRequestBody(req.body);
    const accessToken = typeof body?.accessToken === "string" ? body.accessToken : "";
    const imageDataUrl = typeof body?.imageDataUrl === "string" ? body.imageDataUrl : "";
    const ocrDetails = ocrRequestDetails(body);
    const imageMatch = imageDataUrl.match(imageDataUrlPattern);
    if (accessToken.length < 20 || !imageMatch) return sendError(res, 400, "INVALID_INPUT", "影像或登入憑證格式無法辨識，請重新登入後再試。");
    if (imageDataUrl.length > MAX_SAFE_IMAGE_DATA_URL_LENGTH) return sendError(res, 413, "OCR_PAYLOAD_TOO_LARGE", "照片整理後仍超過可安全傳送的大小，請靠近憑據重拍或裁去周遭背景後再試。");

    const supabaseUrl = process.env.VITE_SUPABASE_URL;
    const supabaseKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    if (!supabaseUrl || !supabaseKey) return sendError(res, 500, "SUPABASE_CONFIG", "觀圖析字服務尚未完成資料庫連線設定。");

    const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: supabaseKey, authorization: `Bearer ${accessToken}` },
    });
    if (!userResponse.ok) return sendError(res, 401, "AUTH_EXPIRED", "登入憑證已失效，請重新登入後再試。");

    const user = asRecord(await userResponse.json().catch(() => null));
    if (typeof user?.id !== "string" || !allowedUserIds.has(user.id)) return sendError(res, 403, "AUTH_FORBIDDEN", "此觀圖析字僅限玉瑟與石琴使用。");

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) return sendError(res, 500, "GEMINI_CONFIG", "觀圖析字服務尚未設定辨讀金鑰。");

    const requestBody = JSON.stringify({
      contents: [{ parts: [
        { text: ocrDetails.prompt },
        { inline_data: { mime_type: imageMatch[1], data: imageMatch[2] } },
      ] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.1, maxOutputTokens: ocrDetails.maxOutputTokens },
    });
    const geminiResolution = await resolveGeminiModels(geminiKey);
    if (geminiResolution.status !== 200) return geminiCatalogFailure(res, geminiResolution.status, geminiResolution.reason);
    if (!geminiResolution.models.length) return sendError(res, 502, "GEMINI_MODEL_UNAVAILABLE", "此辨讀金鑰未列出支援 generateContent 的可用 Gemini 模型。請確認金鑰所屬專案已取得 Gemini 模型使用權限。");
    const geminiModels = geminiResolution.models;

    let responseText = "";
    let responseStatus = 0;
    let responseOk = false;
    for (const model of geminiModels) {
      let response: Response;
      for (let upstreamAttempt = 0; upstreamAttempt < 2; upstreamAttempt += 1) {
        try {
          response = await fetchGemini(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: requestBody,
          }, ocrDetails.timeoutMs);
        } catch (error) {
          if (error instanceof GeminiTransportError && error.reason === "timeout") return sendError(res, 502, "GEMINI_GENERATION_TIMEOUT", ocrDetails.mode === "segment" ? "觀圖析字在長憑據其中一段的影像辨讀階段逾時。請稍後再試，或先改用手動憑據。" : "觀圖析字在影像辨讀階段逾時。已保留較長等待時間；請稍後再試，或改用更近、更清晰的憑據照片。");
          return sendError(res, 502, "GEMINI_GENERATION_CONNECTION", "觀圖析字已開始影像辨讀，但無法連線至辨讀服務。請稍後再試或改用手動憑據。");
        }
        responseStatus = response.status;
        responseText = await response.text();
        responseOk = response.ok;
        if (!(response.status >= 500 && response.status < 600 && upstreamAttempt === 0)) break;
        await pause(GEMINI_UPSTREAM_RETRY_DELAY_MS);
      }
      if (response.ok || response.status !== 404) break;
    }
    if (!responseOk) return geminiFailure(res, responseStatus);

    const payload = modelJson(responseText) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> } | null;
    const raw = payload?.candidates?.[0]?.content?.parts?.find(part => typeof part.text === "string")?.text;
    const result = typeof raw === "string" ? validateResult(modelJson(raw), ocrDetails.maxItems) : null;
    if (!result) return sendError(res, 502, "OCR_RESULT_INVALID", "觀圖析字結果格式不完整，請改用手動憑據。");
    return send(res, 200, result);
  } catch (error) {
    console.error("[ocr]", error);
    return sendError(res, 500, "OCR_INTERNAL_ERROR", "觀圖析字服務暫時無法完成，請稍後重試或改用手動憑據。");
  }
}
