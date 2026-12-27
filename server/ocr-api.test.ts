import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../api/ocr";

function createResponse() {
  let statusCode = 0;
  let body: unknown;
  const headers = new Map<string, string>();
  const response = {
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(value: unknown) {
      body = value;
    },
    setHeader(name: string, value: string) {
      headers.set(name, value);
    },
  };
  return { response, result: () => ({ statusCode, body, headers }) };
}

describe("原生觀圖析字 Vercel 函式", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("拒絕非 POST 請求時仍回傳 JSON 格式的可讀錯誤", async () => {
    const capture = createResponse();

    await handler({ method: "GET" }, capture.response);

    expect(capture.result().statusCode).toBe(405);
    expect(capture.result().body).toEqual({ code: "METHOD_NOT_ALLOWED", message: "只接受 POST 請求。" });
    expect(capture.result().headers.get("Cache-Control")).toBe("no-store");
  });

  it("影像或憑證缺漏時不會進入外部服務，且一律回傳 JSON", async () => {
    const capture = createResponse();

    await handler({ method: "POST", body: {} }, capture.response);

    expect(capture.result().statusCode).toBe(400);
    expect(capture.result().body).toEqual({ code: "INVALID_INPUT", message: "影像或登入憑證格式無法辨識，請重新登入後再試。" });
  });

  it("照片承載超過行動端安全上限時，在進入外部服務前回傳可讀的 413 JSON", async () => {
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: `data:image/jpeg;base64,${"a".repeat(1_800_001)}` } }, capture.response);

    expect(capture.result().statusCode).toBe(413);
    expect(capture.result().body).toMatchObject({ code: "OCR_PAYLOAD_TOO_LARGE" });
  });

  it("依金鑰模型列表選擇可用的 Gemini Flash 模型，不使用已停止服務的舊模型名稱", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [
        { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.6-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-2.0-flash", supportedGenerationMethods: ["generateContent"] },
      ] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"temporarily unavailable"}}', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          seller_name: "書店",
          invoice_number: "AB12345678",
          invoice_date: "2026-08-22",
          random_code: "1234",
          total_amount: 120,
          confidence: 0.88,
          items: [{ title: "筆記本", quantity: 1, unit_price: 120, amount: 120, major: "culture", tags: ["#文具"] }],
        }) }] } }],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();

    await handler({
      method: "POST",
      body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" },
    }, capture.response);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/v1beta/models?");
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("gemini-2.5-flash");
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain("gemini-3.6-flash");
    expect(String(fetchMock.mock.calls.map(call => call[0]))).not.toContain("gemini-2.0-flash:generateContent");
    expect(capture.result().statusCode).toBe(200);
  });

  it("長篇賣場憑據採精簡且受控的逐項輸出，並由金額與數量回推單價", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          seller_name: "全聯實業股份有限公司",
          invoice_number: "",
          invoice_date: "2026-08-24",
          random_code: "",
          total_amount: 4492,
          confidence: 0.91,
          items: [{ title: "雙味會奶茶", quantity: 4, amount: 356, major: "food" }],
        }) }] } }],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    const requestPayload = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
    expect(requestPayload.generationConfig).toMatchObject({ responseMimeType: "application/json", maxOutputTokens: 2048 });
    expect(requestPayload.contents[0].parts[0].text).toContain("items 至多 30 項");
    expect(capture.result().body).toMatchObject({ items: [{ title: "雙味會奶茶", quantity: 4, amount: 356, unit_price: 89, major: "food" }] });
  });

  it("長憑據分段模式僅要求本段可見內容，並以較小項目上限與輸出預算縮短單次辨讀", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ seller_name: "", invoice_number: "", invoice_date: "", random_code: "", total_amount: 0, confidence: 0.8, items: [{ title: "鮮乳", quantity: 1, amount: 89, major: "food" }] }) }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=", mode: "segment", segmentPosition: "middle" } }, capture.response);

    const requestPayload = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
    expect(requestPayload.generationConfig).toMatchObject({ responseMimeType: "application/json", maxOutputTokens: 1024 });
    expect(requestPayload.contents[0].parts[0].text).toContain("中段分段");
    expect(requestPayload.contents[0].parts[0].text).toContain("items 至多 10 項");
    expect(capture.result().body).toMatchObject({ items: [{ title: "鮮乳", unit_price: 89 }] });
  });

  it("Gemini 暫時回傳 5xx 時在同一分段短暫等待後重試一次，不立刻放棄整張憑據", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"temporary upstream issue"}}', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ seller_name: "", invoice_number: "", invoice_date: "", random_code: "", total_amount: 89, confidence: 0.8, items: [{ title: "鮮乳", quantity: 1, amount: 89, major: "food" }] }) }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=", mode: "segment", segmentPosition: "middle" } }, capture.response);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("gemini-2.5-flash-lite:generateContent");
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain("gemini-2.5-flash-lite:generateContent");
    expect(capture.result().statusCode).toBe(200);
  });

  it("模型列表無可用文字生成模型時，不猜測固定模型名稱並回傳可供手機端分類的模型錯誤代碼", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.0-flash", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 })));
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    expect(capture.result().statusCode).toBe(502);
    expect(capture.result().body).toMatchObject({ code: "GEMINI_MODEL_UNAVAILABLE" });
  });

  it("模型清單端點拒絕時保留 API 或金鑰問題，不以不存在的固定模型掩蓋原因", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"API has not been used"}}', { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(capture.result().statusCode).toBe(502);
    expect(capture.result().body).toMatchObject({ code: "GEMINI_MODEL_CATALOG_UNAVAILABLE" });
  });

  it("Gemini 額度用盡時回傳獨立代碼而不混同為網站端點 404", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":{"message":"quota exhausted"}}', { status: 429 })));
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    expect(capture.result().statusCode).toBe(502);
    expect(capture.result().body).toMatchObject({ code: "GEMINI_QUOTA" });
  });

  it("Gemini 影像辨讀連線中斷時明確標示為影像辨讀階段，而不讓用戶端只得到 Load failed", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 }))
      .mockRejectedValueOnce(new TypeError("upstream connection reset")));
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    expect(capture.result().statusCode).toBe(502);
    expect(capture.result().body).toMatchObject({ code: "GEMINI_GENERATION_CONNECTION" });
  });

  it("Gemini 模型目錄連線中斷時明確標示照片尚未送入辨讀", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"id":"f4eadea9-c5d4-476a-9996-cc9591a6d43e"}', { status: 200 }))
      .mockRejectedValueOnce(new TypeError("catalog connection reset")));
    const capture = createResponse();

    await handler({ method: "POST", body: { accessToken: "a".repeat(24), imageDataUrl: "data:image/jpeg;base64,aGVsbG8=" } }, capture.response);

    expect(capture.result().statusCode).toBe(502);
    expect(capture.result().body).toMatchObject({ code: "GEMINI_CATALOG_CONNECTION", message: expect.stringContaining("照片尚未送入辨讀") });
  });
});

describe("觀圖析字帳號限制", () => {
  it("非指定帳號回傳 403，且不呼叫 Gemini", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"id":"someone-else"}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const capture = createResponse();
    await handler({ method: "POST", body: { accessToken: "a".repeat(30), imageDataUrl: "data:image/jpeg;base64,AAAA" } }, capture.response);
    expect(capture.result().statusCode).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
