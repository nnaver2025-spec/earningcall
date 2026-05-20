import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = Number(process.env.PORT || 5177);
const ROOT = process.cwd();
const PUBLIC_DIR = join(ROOT, "public");

loadDotEnv(join(ROOT, ".env"));

// SQLite 캐시 및 방문자 데이터베이스 초기화
const db = new DatabaseSync(join(ROOT, "earningcall.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    ticker TEXT,
    fiscal_year TEXT,
    quarter TEXT,
    report_data TEXT,
    created_at INTEGER
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS visitor_stats (
    date_str TEXT,
    ip TEXT,
    PRIMARY KEY (date_str, ip)
  )
`);

const selectReportStmt = db.prepare("SELECT report_data FROM reports WHERE id = ?");
const insertReportStmt = db.prepare("INSERT OR REPLACE INTO reports (id, ticker, fiscal_year, quarter, report_data, created_at) VALUES (?, ?, ?, ?, ?, ?)");

const insertVisitorStmt = db.prepare("INSERT OR IGNORE INTO visitor_stats (date_str, ip) VALUES (?, ?)");
const countDailyVisitorsStmt = db.prepare("SELECT COUNT(DISTINCT ip) as count FROM visitor_stats WHERE date_str = ?");

function getLocalDateString() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function recordVisit(ip) {
  const dateStr = getLocalDateString();
  try {
    insertVisitorStmt.run(dateStr, ip);
  } catch (err) {
    console.error("Failed to record visit:", err);
  }
}

function getDailyVisitorCount() {
  const dateStr = getLocalDateString();
  try {
    const row = countDailyVisitorsStmt.get(dateStr);
    return row ? row.count : 0;
  } catch (err) {
    console.error("Failed to count daily visitors:", err);
    return 0;
  }
}

// 실시간 접속자 추적 (인메모리 Map)
const activeUsers = new Map(); // ip -> lastSeenTimestamp
const ACTIVE_USER_TIMEOUT_MS = 5 * 60 * 1000; // 5분

function recordActiveUser(ip) {
  activeUsers.set(ip, Date.now());
}

function getActiveUserCount() {
  const now = Date.now();
  for (const [ip, lastSeen] of activeUsers.entries()) {
    if (now - lastSeen > ACTIVE_USER_TIMEOUT_MS) {
      activeUsers.delete(ip);
    }
  }
  return activeUsers.size;
}


function getCachedReport(ticker, fiscalYear, quarter) {
  try {
    const id = `${ticker.toUpperCase()}-${String(fiscalYear).toUpperCase()}-${quarter.toUpperCase()}`;
    const row = selectReportStmt.get(id);
    if (row !== undefined) {
      return JSON.parse(row.report_data);
    }
  } catch (err) {
    console.error("Cache lookup error:", err);
  }
  return null;
}

function saveReportToCache(ticker, fiscalYear, quarter, reportData) {
  try {
    const id = `${ticker.toUpperCase()}-${String(fiscalYear).toUpperCase()}-${quarter.toUpperCase()}`;
    insertReportStmt.run(id, ticker.toUpperCase(), String(fiscalYear).toUpperCase(), quarter.toUpperCase(), JSON.stringify(reportData), Date.now());
  } catch (err) {
    console.error("Cache save error:", err);
  }
}

// IP Rate Limiter
const ipLimits = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const RATE_LIMIT_MAX_REQUESTS = 5;

function getClientIp(req) {
  const xForwardedFor = req.headers["x-forwarded-for"];
  if (xForwardedFor) {
    return xForwardedFor.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "127.0.0.1";
}

function isRateLimited(ip) {
  const now = Date.now();
  const timestamps = ipLimits.get(ip) || [];
  const activeTimestamps = timestamps.filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
  ipLimits.set(ip, activeTimestamps);
  
  if (activeTimestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    console.log(`[Rate Limit] Blocked IP: ${ip}, Hits: ${activeTimestamps.length}`);
    return true;
  }
  return false;
}

function recordRateLimitHit(ip) {
  const now = Date.now();
  const timestamps = ipLimits.get(ip) || [];
  timestamps.push(now);
  ipLimits.set(ip, timestamps);
  console.log(`[Rate Limit] Recorded hit for IP: ${ip}, Hits in last hour: ${timestamps.length}`);
}

const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 45000);
const MAX_TRANSCRIPT_CHARS = 180000;
const STOCK_ANALYSIS_ORIGIN = "https://stockanalysis.com";
const SYMBOL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TRANSCRIPT_AVAILABILITY_TTL_MS = 6 * 60 * 60 * 1000;

let symbolCache = null;
let symbolCacheExpiresAt = 0;
let symbolCachePromise = null;
const transcriptAvailabilityCache = new Map();

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0"
];

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

function loadDotEnv(filePath) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const key = match[1];
    const value = match[2].trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = value;
  }
}

const reportSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "ticker",
    "company_name",
    "period",
    "session",
    "one_line_conclusion",
    "quality_score",
    "stock_reaction",
    "company_overview",
    "earnings_vs_consensus",
    "guidance_change",
    "management_tone",
    "management_message",
    "surprise_points",
    "kpis",
    "guidance",
    "qa_pressure_points",
    "qa",
    "changed_from_prior",
    "next_quarter_watchpoints",
    "score_rationale",
    "source_limits"
  ],
  properties: {
    ticker: { type: "string" },
    company_name: { type: "string" },
    period: { type: "string" },
    session: { type: "string" },
    one_line_conclusion: { type: "string" },
    quality_score: {
      type: "object",
      additionalProperties: false,
      required: ["score", "label"],
      properties: {
        score: { type: "integer", minimum: 1, maximum: 10 },
        label: { type: "string" }
      }
    },
    stock_reaction: {
      type: "object",
      additionalProperties: false,
      required: ["reaction", "reason"],
      properties: {
        reaction: { type: "string" },
        reason: { type: "string" }
      }
    },
    company_overview: { type: "string" },
    earnings_vs_consensus: {
      type: "object",
      additionalProperties: false,
      required: ["eps_non_gaap", "eps_gaap", "revenue", "revenue_estimate", "revenue_yoy", "note"],
      properties: {
        eps_non_gaap: { type: "string" },
        eps_gaap: { type: "string" },
        revenue: { type: "string" },
        revenue_estimate: { type: "string" },
        revenue_yoy: { type: "string" },
        note: { type: "string" }
      }
    },
    guidance_change: {
      type: "object",
      additionalProperties: false,
      required: ["summary", "direction", "evidence"],
      properties: {
        summary: { type: "string" },
        direction: { type: "string" },
        evidence: {
          type: "array",
          maxItems: 4,
          items: { type: "string" }
        }
      }
    },
    management_tone: {
      type: "object",
      additionalProperties: false,
      required: ["label", "summary", "evidence"],
      properties: {
        label: { type: "string" },
        summary: { type: "string" },
        evidence: {
          type: "array",
          maxItems: 4,
          items: { type: "string" }
        }
      }
    },
    management_message: { type: "string" },
    surprise_points: {
      type: "array",
      minItems: 3,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail"],
        properties: {
          title: { type: "string" },
          detail: { type: "string" }
        }
      }
    },
    kpis: {
      type: "array",
      minItems: 3,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["metric", "current", "prior", "change"],
        properties: {
          metric: { type: "string" },
          current: { type: "string" },
          prior: { type: "string" },
          change: { type: "string" }
        }
      }
    },
    guidance: { type: "string" },
    qa_pressure_points: {
      type: "array",
      minItems: 3,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "why_it_matters", "management_answer_quality"],
        properties: {
          topic: { type: "string" },
          why_it_matters: { type: "string" },
          management_answer_quality: { type: "string" }
        }
      }
    },
    qa: {
      type: "array",
      minItems: 5,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "question", "answer"],
        properties: {
          topic: { type: "string" },
          question: { type: "string" },
          answer: { type: "string" }
        }
      }
    },
    changed_from_prior: {
      type: "array",
      minItems: 3,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "previous", "current", "direction"],
        properties: {
          topic: { type: "string" },
          previous: { type: "string" },
          current: { type: "string" },
          direction: { type: "string" }
        }
      }
    },
    next_quarter_watchpoints: {
      type: "array",
      minItems: 3,
      maxItems: 6,
      items: { type: "string" }
    },
    score_rationale: {
      type: "object",
      additionalProperties: false,
      required: ["positive", "negative"],
      properties: {
        positive: {
          type: "array",
          maxItems: 6,
          items: { type: "string" }
        },
        negative: {
          type: "array",
          maxItems: 6,
          items: { type: "string" }
        }
      }
    },
    source_limits: { type: "string" }
  }
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/status") {
      const clientIp = getClientIp(req);
      recordActiveUser(clientIp);
      recordVisit(clientIp);

      const llm = getActiveLlm();
      return json(res, 200, {
        ok: true,
        provider: llm.provider,
        model: llm.model,
        openaiConfigured: hasUsableOpenAIKey(),
        geminiConfigured: hasUsableGeminiKey(),
        requestedProvider: process.env.LLM_PROVIDER || "auto",
        transcriptProvider: "StockAnalysis public pages",
        stats: {
          activeUsers: getActiveUserCount(),
          dailyVisitors: getDailyVisitorCount()
        }
      });
    }

    if (req.method === "GET" && url.pathname === "/api/recent-tickers") {
      try {
        const stmt = db.prepare(`
          SELECT ticker, MAX(created_at) as last_created 
          FROM reports 
          GROUP BY ticker 
          ORDER BY last_created DESC 
          LIMIT 5
        `);
        const rows = stmt.all();
        const tickers = rows.map(r => r.ticker).filter(Boolean);
        
        // Fallback popular tickers
        const fallbacks = ["NVDA", "TSLA", "AAPL", "MSFT", "AMZN"];
        const uniqueTickers = [...new Set([...tickers, ...fallbacks])].slice(0, 5);
        
        return json(res, 200, { ok: true, tickers: uniqueTickers });
      } catch (err) {
        return json(res, 200, { ok: true, tickers: ["NVDA", "TSLA", "AAPL", "MSFT", "AMZN"] });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/transcripts") {
      const ticker = normalizeTicker(url.searchParams.get("ticker") || "");
      if (!ticker) return json(res, 400, { error: "Ticker is required" });
      const data = await getTranscriptEvents(ticker);
      return json(res, 200, data);
    }

    if (req.method === "GET" && url.pathname === "/api/symbols") {
      const query = url.searchParams.get("q") || "";
      const limit = Number(url.searchParams.get("limit") || 12);
      const results = await searchSymbols(query, Math.min(Math.max(limit, 1), 20));
      return json(res, 200, {
        query,
        count: results.length,
        results
      });
    }

    if (req.method === "POST" && url.pathname === "/api/analyze-event") {
      const clientIp = getClientIp(req);
      const bypassParam = url.searchParams.get("bypass");
      const adminBypassKey = process.env.ADMIN_BYPASS_KEY || "tester_bypass_key_2026";

      const body = await readJson(req);
      const validation = validateAnalyzeEventBody(body);
      if (!validation.ok) return json(res, 400, { error: validation.error });

      const ticker = normalizeTicker(body.ticker);
      const fiscalYear = String(body.event.fiscalYear);
      const quarter = String(body.event.quarter);

      // 1. 캐시 조회 (동일 티커, 연도, 분기 리포트가 있으면 즉시 반환)
      const cached = getCachedReport(ticker, fiscalYear, quarter);
      if (cached) {
        console.log(`[Cache Hit] Ticker: ${ticker}, Period: ${fiscalYear} ${quarter}`);
        return json(res, 200, cached);
      }

      // 2. 캐시 미스 시 Rate Limit 체크 (어드민 우회 키가 다를 때만 체크)
      if (bypassParam !== adminBypassKey) {
        if (isRateLimited(clientIp)) {
          return json(res, 429, {
            error: "테스트 단계로, 과도한 API 비용 청구를 방지하기 위해 분석 횟수가 제한되었습니다 (1시간당 최대 5회)."
          });
        }
      }

      // 3. 신규 실적발표 분석 진행 (LLM 호출)
      const transcriptPayload = await getTranscriptText(body.event.sourceUrl);
      const priorContext = await getPriorQuarterContext(ticker, body.event);
      const analysisInput = {
        ticker,
        companyName: body.companyName || transcriptPayload.companyName || body.ticker,
        fiscalYear,
        quarter: body.event.quarter,
        callDate: body.event.callDate || transcriptPayload.callDate || "Unknown",
        session: "실적 발표",
        stockReaction: "Unknown",
        revenueConsensus: "N/A",
        epsConsensus: "N/A",
        preview: body.event.preview || "",
        priorContext,
        sourceUrl: body.event.sourceUrl,
        transcript: transcriptPayload.transcript
      };

      const analysis = await runAnalysisWithFallback(analysisInput);
      const responseData = {
        report: analysis.report,
        mode: analysis.provider,
        model: analysis.model,
        fallbackReason: analysis.fallbackReason || null,
        source: {
          provider: "StockAnalysis",
          url: analysisInput.sourceUrl,
          transcriptChars: transcriptPayload.transcript.length
        }
      };

      // 4. 신규 분석 완료된 리포트를 SQLite DB 캐시에 저장
      saveReportToCache(ticker, fiscalYear, quarter, responseData);

      // 5. Rate Limit 히트 기록 (캐시 미스 상태에서 실제 LLM 호출에 성공한 경우만 기록)
      if (bypassParam !== adminBypassKey) {
        recordRateLimitHit(clientIp);
      }

      return json(res, 200, responseData);
    }

    if (req.method === "GET") {
      return serveStatic(url.pathname, res);
    }

    return json(res, 405, { error: "Method not allowed" });
  } catch (error) {
    console.error(error);
    return json(res, 500, {
      error: error instanceof Error ? error.message : "Unknown server error"
    });
  }
});

server.listen(PORT, () => {
  console.log(`새벽새김 (Saebyeok-Saegim) dev server running at http://127.0.0.1:${PORT}`);
});

function getActiveLlm() {
  const requested = String(process.env.LLM_PROVIDER || "auto").trim().toLowerCase();
  if (requested === "demo") return { provider: "demo", model: null };
  if (requested === "gemini") {
    return hasUsableGeminiKey()
      ? { provider: "gemini", model: GEMINI_MODEL }
      : { provider: "demo", model: null };
  }
  if (requested === "openai") {
    return hasUsableOpenAIKey()
      ? { provider: "openai", model: OPENAI_MODEL }
      : { provider: "demo", model: null };
  }
  if (hasUsableGeminiKey()) return { provider: "gemini", model: GEMINI_MODEL };
  if (hasUsableOpenAIKey()) return { provider: "openai", model: OPENAI_MODEL };
  return { provider: "demo", model: null };
}

function hasUsableGeminiKey() {
  const key = String(process.env.GEMINI_API_KEY || "").trim();
  return key.length > 20 && !/^your[_-]/i.test(key);
}

function hasUsableOpenAIKey() {
  const key = String(process.env.OPENAI_API_KEY || "").trim();
  return /^sk-/.test(key) && !/^sk-your/i.test(key) && !/your[_-]?open/i.test(key);
}

async function runAnalysisWithFallback(input) {
  const llm = getActiveLlm();

  if (llm.provider === "gemini") {
    try {
      return {
        report: await analyzeWithGemini(input),
        provider: "gemini",
        model: GEMINI_MODEL
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (hasUsableOpenAIKey() && isTransientGeminiError(message)) {
        return {
          report: await analyzeWithOpenAI(input),
          provider: "openai",
          model: OPENAI_MODEL,
          fallbackReason: `Gemini temporary error: ${message}`
        };
      }
      throw new Error(toUserFriendlyAnalysisError(message));
    }
  }

  if (llm.provider === "openai") {
    return {
      report: await analyzeWithOpenAI(input),
      provider: "openai",
      model: OPENAI_MODEL
    };
  }

  return {
    report: buildDemoReport(input),
    provider: "demo",
    model: null
  };
}

function isTransientGeminiError(message) {
  return /high demand|try again later|temporar|overload|unavailable|quota|rate|timeout|abort|429|503|500/i.test(message);
}

function toUserFriendlyAnalysisError(message) {
  if (isTransientGeminiError(message)) {
    return "Gemini 모델이 일시적으로 혼잡합니다. 잠시 후 다시 시도하거나, 실제 OpenAI API 키를 설정하면 자동 우회됩니다.";
  }
  if (/incorrect api key|invalid api key|api key not valid/i.test(message)) {
    return "API 키가 올바르지 않습니다. .env 파일에서 예시 키가 남아 있지 않은지 확인해 주세요.";
  }
  return message;
}

async function searchSymbols(query, limit) {
  const normalized = normalizeSymbolQuery(query);
  if (!normalized) return [];

  const symbols = await getSymbolUniverse();
  const candidates = symbols
    .map((item) => ({ item, score: scoreSymbolMatch(item, normalized) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.symbol.localeCompare(b.item.symbol))
    .slice(0, limit)
    .map((entry) => entry.item);

  return Promise.all(
    candidates.map(async (item) => ({
      ...item,
      transcriptStatus: await getTranscriptAvailability(item.symbol)
    }))
  );
}

async function getSymbolUniverse() {
  const now = Date.now();
  if (symbolCache && symbolCacheExpiresAt > now) return symbolCache;
  if (symbolCachePromise) return symbolCachePromise;

  symbolCachePromise = (async () => {
    const [nasdaqText, otherText] = await Promise.all([
      fetchExternalText("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"),
      fetchExternalText("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt")
    ]);
    const seen = new Map();
    for (const item of [...parseNasdaqListed(nasdaqText), ...parseOtherListed(otherText)]) {
      if (!item.symbol || item.testIssue) continue;
      if (!seen.has(item.symbol)) seen.set(item.symbol, item);
    }
    symbolCache = [...seen.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
    symbolCacheExpiresAt = Date.now() + SYMBOL_CACHE_TTL_MS;
    symbolCachePromise = null;
    return symbolCache;
  })().catch((error) => {
    symbolCachePromise = null;
    throw error;
  });

  return symbolCachePromise;
}

function parseNasdaqListed(text) {
  return parsePipeDirectory(text).map((row) => ({
    symbol: normalizeTicker(row.Symbol),
    name: cleanupSecurityName(row["Security Name"]),
    exchange: "NASDAQ",
    etf: row.ETF === "Y",
    type: inferInstrumentType(row["Security Name"], row.ETF === "Y"),
    testIssue: row["Test Issue"] === "Y"
  }));
}

function parseOtherListed(text) {
  return parsePipeDirectory(text).map((row) => ({
    symbol: normalizeTicker(row["ACT Symbol"]),
    name: cleanupSecurityName(row["Security Name"]),
    exchange: exchangeName(row.Exchange),
    etf: row.ETF === "Y",
    type: inferInstrumentType(row["Security Name"], row.ETF === "Y"),
    testIssue: row["Test Issue"] === "Y"
  }));
}

function parsePipeDirectory(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.includes("|"));
  const header = lines.shift()?.split("|") || [];
  return lines
    .filter((line) => !/^File Creation Time/i.test(line))
    .map((line) => {
      const values = line.split("|");
      return Object.fromEntries(header.map((key, index) => [key, values[index] || ""]));
    });
}

function cleanupSecurityName(name) {
  return String(name || "")
    .replace(/\s+/g, " ")
    .replace(/\s+-\s+Common Stock$/i, "")
    .trim();
}

function exchangeName(code) {
  return {
    A: "NYSE American",
    N: "NYSE",
    P: "NYSE Arca",
    Z: "Cboe BZX",
    V: "IEXG"
  }[code] || code || "Unknown";
}

function inferInstrumentType(name, isEtf) {
  if (isEtf) return "ETF";
  const value = String(name || "").toLowerCase();
  if (/\b(warrant|right|unit|preferred|depositary share|note|bond|debenture)\b/.test(value)) return "Other";
  if (/\b(common stock|ordinary shares|american depositary|adr|class [abck] common)\b/.test(value)) return "Stock";
  return "Stock";
}

function normalizeSymbolQuery(query) {
  return String(query || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
}

function scoreSymbolMatch(item, query) {
  const symbol = item.symbol.toUpperCase();
  const name = item.name.toUpperCase();
  const compactQuery = query.replace(/\s+/g, "");
  let score = 0;
  let matched = false;
  if (symbol === compactQuery) {
    score += 1000;
    matched = true;
  }
  if (symbol.startsWith(compactQuery)) {
    score += 700 - symbol.length;
    matched = true;
  }
  if (symbol.includes(compactQuery)) {
    score += 350;
    matched = true;
  }
  if (name.startsWith(query)) {
    score += 260;
    matched = true;
  }
  if (name.includes(query)) {
    score += 180;
    matched = true;
  }
  if (!matched) return 0;
  if (item.type === "Stock") score += 40;
  if (item.etf) score -= 20;
  return score;
}

async function getTranscriptAvailability(ticker) {
  const now = Date.now();
  const cached = transcriptAvailabilityCache.get(ticker);
  if (cached && cached.expiresAt > now) return cached.status;

  let status = "unavailable";
  try {
    const events = await getTranscriptEvents(ticker);
    status = events.events.length ? "available" : "unavailable";
  } catch {
    status = "unavailable";
  }
  transcriptAvailabilityCache.set(ticker, {
    status,
    expiresAt: now + TRANSCRIPT_AVAILABILITY_TTL_MS
  });
  return status;
}

async function getTranscriptEvents(ticker) {
  const slug = ticker.toLowerCase();
  const url = `${STOCK_ANALYSIS_ORIGIN}/stocks/${encodeURIComponent(slug)}/transcripts/`;
  const html = await fetchExternalText(url);

  if (/404|Page Not Found/i.test(html.slice(0, 2000))) {
    throw new Error(`${ticker} transcript 페이지를 찾지 못했습니다.`);
  }

  const companyName = extractCompanyName(html, ticker);
  const events = [];
  const anchorPattern = /<a[^>]+href="([^"]*\/stocks\/[^"]+\/transcripts\/[^"]+\/)"[^>]*>\s*Earnings Call:\s*Q([1-4])\s*(\d{4})\s*<\/a>/gi;
  let match;

  while ((match = anchorPattern.exec(html))) {
    const sourceUrl = new URL(match[1], STOCK_ANALYSIS_ORIGIN).toString();
    const idMatch = match[1].match(/transcripts\/([^/]+)\//i);
    const id = idMatch ? idMatch[1] : `${match[3]}-q${match[2]}-${events.length}`;
    const cardStart = Math.max(0, match.index);
    const cardEnd = html.indexOf("</li>", match.index);
    const cardHtml = html.slice(cardStart, cardEnd > cardStart ? cardEnd : match.index + 1600);

    events.push({
      id,
      ticker,
      companyName,
      fiscalYear: Number(match[3]),
      quarter: `Q${match[2]}`,
      callDate: extractCardDate(cardHtml),
      preview: extractCardPreview(cardHtml),
      sourceUrl
    });
  }

  if (!events.length) {
    throw new Error(`${ticker}의 어닝콜 transcript 목록을 찾지 못했습니다.`);
  }

  return {
    ticker,
    companyName,
    sourceUrl: url,
    events
  };
}

async function getTranscriptText(sourceUrl) {
  assertAllowedStockAnalysisUrl(sourceUrl);
  const html = await fetchExternalText(sourceUrl);
  const text = htmlToText(html);
  const title = firstMatch(text, /Earnings Call:\s*Q([1-4])\s*(\d{4})/i);
  const companyName = firstMatch(text, /([A-Z][A-Za-z0-9 .,&'-]+ Inc\.|[A-Z][A-Za-z0-9 .,&'-]+ Corporation|[A-Z][A-Za-z0-9 .,&'-]+ Corp\.)\s*\([A-Z.]+\)/i);
  const transcript = extractTranscriptBody(text);

  if (transcript.length < 400) {
    throw new Error("Transcript 본문을 충분히 추출하지 못했습니다.");
  }

  return {
    title: title || "Earnings Call",
    companyName: companyName || "",
    callDate: extractTranscriptDate(text),
    transcript
  };
}

async function getPriorQuarterContext(ticker, currentEvent) {
  try {
    const { events } = await getTranscriptEvents(ticker);
    const currentRank = periodRank(currentEvent);
    const priorEvent = events
      .filter((event) => periodRank(event) < currentRank)
      .sort((a, b) => periodRank(b) - periodRank(a))[0];

    if (!priorEvent) {
      return {
        available: false,
        note: "No prior quarter transcript was found."
      };
    }

    const priorText = await getTranscriptText(priorEvent.sourceUrl);
    return {
      available: true,
      fiscalYear: priorEvent.fiscalYear,
      quarter: priorEvent.quarter,
      callDate: priorEvent.callDate,
      preview: priorEvent.preview || "",
      sourceUrl: priorEvent.sourceUrl,
      transcriptExcerpt: priorText.transcript.slice(0, 60000)
    };
  } catch (error) {
    return {
      available: false,
      note: error instanceof Error ? error.message : "Prior quarter context could not be loaded."
    };
  }
}

function periodRank(event) {
  const quarter = Number(String(event.quarter || "").replace(/[^1-4]/g, ""));
  return Number(event.fiscalYear) * 4 + quarter;
}

function extractTranscriptBody(text) {
  const firstMarker = text.indexOf("Full Transcript AI Summary");
  const startSearch = firstMarker >= 0 ? firstMarker + "Full Transcript AI Summary".length : 0;
  const secondMarker = text.indexOf("Full Transcript AI Summary", startSearch);
  let start = secondMarker >= 0 ? secondMarker + "Full Transcript AI Summary".length : startSearch;

  const afterAudio = text.indexOf("Play Audio", start);
  if (afterAudio >= 0 && afterAudio < start + 100) start = afterAudio + "Play Audio".length;

  let end = text.indexOf("Powered by", start);
  if (end < 0) end = text.indexOf("Install The App", start);
  if (end < 0) end = text.length;

  return text
    .slice(start, end)
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function analyzeWithOpenAI(body) {
  const transcript = body.transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const omittedChars = Math.max(0, body.transcript.length - transcript.length);
  const metadata = {
    ticker: body.ticker,
    companyName: body.companyName || "Unknown",
    fiscalYear: body.fiscalYear,
    quarter: body.quarter,
    callDate: body.callDate || "Unknown",
    session: body.session || "실적 발표",
    stockReaction: body.stockReaction || "Unknown",
    revenueConsensus: body.revenueConsensus || "N/A",
    epsConsensus: body.epsConsensus || "N/A",
    sourceUrl: body.sourceUrl,
    priorQuarter: body.priorContext?.available
      ? `${body.priorContext.fiscalYear} ${body.priorContext.quarter}`
      : body.priorContext?.note || "not available"
  };

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.15,
      input: [
        {
          role: "system",
          content: [{ type: "input_text", text: buildSystemPrompt() }]
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: [
                "Analyze this US earnings call transcript and return JSON only.",
                `Metadata: ${JSON.stringify(metadata)}`,
                omittedChars
                  ? `Note: transcript was truncated by ${omittedChars} characters because it was very long.`
                  : "Note: full submitted transcript is included.",
                body.preview ? `Provider preview: ${body.preview}` : "",
                body.priorContext?.available
                  ? [
                      "Prior quarter context for comparison:",
                      `Prior period: ${body.priorContext.fiscalYear} ${body.priorContext.quarter}`,
                      body.priorContext.preview ? `Prior provider preview: ${body.priorContext.preview}` : "",
                      "Prior transcript excerpt:",
                      body.priorContext.transcriptExcerpt
                    ]
                      .filter(Boolean)
                      .join("\n")
                  : `Prior quarter context: ${body.priorContext?.note || "not available"}`,
                "Transcript:",
                transcript
              ]
                .filter(Boolean)
                .join("\n\n")
            }
          ]
        }
      ],
      text: {
        format: {
          type: "json_schema",
          name: "earnings_research_report",
          strict: true,
          schema: reportSchema
        }
      }
    })
  });

  const payload = await response.json();
  if (!response.ok) {
    const message = payload?.error?.message || `OpenAI request failed with ${response.status}`;
    throw new Error(message);
  }

  const outputText = extractOutputText(payload);
  if (!outputText) throw new Error("OpenAI response did not include output text");
  return JSON.parse(outputText);
}

async function analyzeWithGemini(body) {
  const transcript = body.transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const omittedChars = Math.max(0, body.transcript.length - transcript.length);
  const metadata = {
    ticker: body.ticker,
    companyName: body.companyName || "Unknown",
    fiscalYear: body.fiscalYear,
    quarter: body.quarter,
    callDate: body.callDate || "Unknown",
    session: body.session || "실적 발표",
    stockReaction: body.stockReaction || "Unknown",
    revenueConsensus: body.revenueConsensus || "N/A",
    epsConsensus: body.epsConsensus || "N/A",
    sourceUrl: body.sourceUrl,
    priorQuarter: body.priorContext?.available
      ? `${body.priorContext.fiscalYear} ${body.priorContext.quarter}`
      : body.priorContext?.note || "not available"
  };
  const prompt = [
    buildSystemPrompt(),
    "Analyze this US earnings call transcript and return JSON only.",
    `Metadata: ${JSON.stringify(metadata)}`,
    omittedChars
      ? `Note: transcript was truncated by ${omittedChars} characters because it was very long.`
      : "Note: full submitted transcript is included.",
    body.preview ? `Provider preview: ${body.preview}` : "",
    body.priorContext?.available
      ? [
          "Prior quarter context for comparison:",
          `Prior period: ${body.priorContext.fiscalYear} ${body.priorContext.quarter}`,
          body.priorContext.preview ? `Prior provider preview: ${body.priorContext.preview}` : "",
          "Prior transcript excerpt:",
          body.priorContext.transcriptExcerpt
        ]
          .filter(Boolean)
          .join("\n")
      : `Prior quarter context: ${body.priorContext?.note || "not available"}`,
    "Transcript:",
    transcript
  ]
    .filter(Boolean)
    .join("\n\n");

  const geminiSchema = toGeminiSchema(reportSchema);
  const modernBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.15,
      responseFormat: {
        text: {
          mimeType: "application/json",
          schema: geminiSchema
        }
      }
    }
  };
  const legacyBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.15,
      responseMimeType: "application/json",
      responseSchema: geminiSchema
    }
  };

  let { response, payload } = await callGeminiGenerateContent(modernBody);
  if (!response.ok && shouldRetryGeminiLegacy(payload)) {
    ({ response, payload } = await callGeminiGenerateContent(legacyBody));
  }
  if (!response.ok) {
    const message = payload?.error?.message || `Gemini request failed with ${response.status}`;
    throw new Error(message);
  }

  const outputText = extractGeminiOutputText(payload);
  if (!outputText) throw new Error("Gemini response did not include output text");
  return JSON.parse(outputText);
}

async function callGeminiGenerateContent(body) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
    {
      method: "POST",
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      headers: {
        "x-goog-api-key": process.env.GEMINI_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }
  );
  const payload = await response.json();
  return { response, payload };
}

function shouldRetryGeminiLegacy(payload) {
  const message = String(payload?.error?.message || "");
  return /responseFormat|Unknown name|Invalid JSON payload|generationConfig/i.test(message);
}

function toGeminiSchema(schema) {
  const clone = JSON.parse(JSON.stringify(schema));
  stripGeminiSchemaKeywords(clone);
  return clone;
}

function stripGeminiSchemaKeywords(value) {
  if (!value || typeof value !== "object") return;
  delete value.additionalProperties;
  delete value.minimum;
  delete value.maximum;
  delete value.minItems;
  delete value.maxItems;
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) {
      for (const item of child) stripGeminiSchemaKeywords(item);
    } else {
      stripGeminiSchemaKeywords(child);
    }
  }
}

function buildSystemPrompt() {
  return `
You are a Korean-speaking equity research analyst.
Your job is to convert an earnings call transcript into a strict Korean research report schema.

Rules:
- Use Korean for all narrative fields.
- Never invent numbers, consensus, stock reaction, guidance, or quotes.
- If the transcript does not provide a value, write "미공시", "N/A", or "Unknown".
- Separate facts from interpretation.
- Prefer management's forward-looking statements for guidance.
- Q&A must contain 5 to 8 items when the transcript has enough real analyst questions. If the transcript has fewer than 5 real Q&A items, include all real Q&A items and fill remaining items with topic "Q&A 부족" explaining that the transcript did not provide enough Q&A.
- Surprise points should explain what matters to investors, not just restate facts.
- Score must be explainable using the scoring rubric below.
- Mention source limitations in source_limits, especially when consensus or stock reaction data was not supplied.
- one_line_conclusion must be one direct investor takeaway sentence.
- guidance_change must compare current guidance with prior quarter context when available; otherwise explain that comparison is limited.
- management_tone.label must be one of "Confident", "Cautious", "Defensive", "Mixed", or "Unknown".
- qa_pressure_points must focus on analyst questions that expose investor concern, not ordinary Q&A summaries.
- changed_from_prior must compare current wording against the prior quarter context. If prior context is not available, fill 3 items explaining "comparison data is insufficient".
- next_quarter_watchpoints must be concrete items to check next quarter.
- kpis must be an array of objects with { metric, current, prior, change }. Each KPI should show the metric name, current quarter value, prior quarter value, and the change (e.g. "+16% YoY"). If prior quarter data is not available, set prior to "N/A" and change to "N/A". Include key financial metrics like revenue, EPS, segment revenues, margins, and other important operating metrics mentioned in the transcript.

Quality score rubric:
Start at 5.
Add 1 point for each strong item:
- revenue growth or clear demand strength
- margin improvement or resilient profitability
- raised guidance or strong forward outlook
- major product/customer/project inflection
- Q&A confirms demand, pricing power, or execution confidence
Subtract 1 point for each weak item:
- revenue miss or deterioration
- margin compression
- weak/withdrawn guidance
- supply, regulatory, competitive, customer concentration, or macro risk
- management tone is defensive or visibility is poor
Clamp the final score between 1 and 10.

The final JSON must follow the provided schema exactly.
`.trim();
}

function buildDemoReport(body) {
  const ticker = body.ticker.toUpperCase();
  const period = `${body.fiscalYear}년 ${body.quarter}`;
  const previewText = body.preview || extractFirstSentence(body.transcript);
  return {
    ticker,
    company_name: body.companyName || ticker,
    period,
    one_line_conclusion: `${ticker} ${period} transcript는 수집됐고, 실제 투자 판단용 분석은 OpenAI 키 설정 후 생성됩니다.`,
    session: body.session || "실적 발표",
    quality_score: {
      score: 5,
      label: "데모"
    },
    stock_reaction: {
      reaction: "Unknown",
      reason: "주가 반응 데이터는 아직 연결되지 않았습니다. OPENAI_API_KEY를 설정하면 transcript 기반 원인 해석을 생성합니다."
    },
    company_overview: `${body.companyName || ticker}의 ${period} 어닝콜입니다. 현재는 데모 모드라 원문 기반 정밀 분석 대신 수집된 transcript와 제공 요약의 존재만 확인합니다.`,
    earnings_vs_consensus: {
      eps_non_gaap: "N/A",
      eps_gaap: "N/A",
      revenue: "N/A",
      revenue_estimate: "N/A",
      revenue_yoy: "N/A",
      note: "OPENAI_API_KEY 미설정 상태라 실적 수치 추출을 수행하지 않았습니다."
    },
    guidance_change: {
      summary: body.priorContext?.available
        ? `${body.priorContext.fiscalYear}년 ${body.priorContext.quarter}와 비교할 준비가 됐지만, 실제 문장 비교는 OpenAI 키 설정 후 실행됩니다.`
        : "이전 분기 비교 데이터가 부족합니다.",
      direction: "Unknown",
      evidence: [body.preview || "데모 모드에서는 guidance evidence를 추출하지 않습니다."]
    },
    management_tone: {
      label: "Unknown",
      summary: "데모 모드에서는 경영진 톤을 판정하지 않습니다.",
      evidence: [previewText || "OPENAI_API_KEY 설정 후 톤 근거를 추출합니다."]
    },
    management_message: previewText || "Transcript는 정상적으로 수집됐지만 실제 분석은 API 키 설정 후 실행됩니다.",
    surprise_points: [
      {
        title: "검색 기반 수집 성공",
        detail: `${ticker}의 ${period} transcript를 공개 페이지에서 가져왔습니다.`
      },
      {
        title: "분기 선택형 UX",
        detail: "사용자는 티커 검색 후 원하는 회계연도와 분기를 선택해 같은 템플릿으로 비교할 수 있습니다."
      },
      {
        title: "분석 엔진 대기",
        detail: "OPENAI_API_KEY를 설정하면 경영진 메시지, 가이던스, Q&A, KPI를 실제 원문에서 추출합니다."
      }
    ],
    kpis: [
      { metric: "Transcript 길이", current: `${body.transcript.length.toLocaleString()}자`, prior: "N/A", change: "N/A" },
      { metric: "출처", current: body.sourceUrl, prior: "N/A", change: "N/A" },
      { metric: "컨센서스 및 주가 반응", current: "미연결", prior: "N/A", change: "N/A" }
    ],
    guidance: "데모 모드입니다. 실제 분석에서는 outlook, expect, guidance, next quarter, demand, margin 관련 발언을 우선 추출합니다.",
    qa_pressure_points: [
      {
        topic: "데이터 연결",
        why_it_matters: "어닝콜 서비스의 핵심은 원문 수집과 LLM 분석이 모두 성공하는 것입니다.",
        management_answer_quality: "데모 모드"
      },
      {
        topic: "컨센서스 공백",
        why_it_matters: "가이던스가 시장 예상 대비 높은지 낮은지 판단하려면 별도 컨센서스 데이터가 필요합니다.",
        management_answer_quality: "N/A"
      },
      {
        topic: "주가 반응 공백",
        why_it_matters: "실적 발표 이후 가격 반응 원인을 분리하려면 장후/다음 거래일 가격 데이터가 필요합니다.",
        management_answer_quality: "N/A"
      }
    ],
    qa: [
      {
        topic: "자동 수집",
        question: "이 분기의 어닝콜 원문을 가져왔는가?",
        answer: `예. ${ticker} ${period} transcript 본문을 서버에서 추출했습니다.`
      },
      {
        topic: "분석 실행",
        question: "왜 완성형 리포트가 아니라 데모 결과인가?",
        answer: "현재 OPENAI_API_KEY가 설정되지 않았기 때문입니다."
      },
      {
        topic: "서비스화",
        question: "다음 단계는 무엇인가?",
        answer: "API 키 설정, 주가 반응 데이터, 컨센서스 데이터, 저장 기능을 붙이면 실제 서비스 흐름이 됩니다."
      },
      {
        topic: "Q&A 확장",
        question: "실제 분석에서는 Q&A를 몇 개까지 보여주는가?",
        answer: "충분한 질문이 있으면 5~8개의 주요 질문과 답변을 같은 형식으로 정리합니다."
      },
      {
        topic: "형식 유지",
        question: "투자자 해석 같은 항목도 붙는가?",
        answer: "아니요. Q&A는 질문과 답변 중심의 간단한 형식으로 유지합니다."
      }
    ],
    changed_from_prior: [
      {
        topic: "가이던스 표현",
        previous: body.priorContext?.available ? "이전 분기 transcript 컨텍스트 수집됨" : "비교 데이터 부족",
        current: "데모 모드에서는 실제 문장 비교 미실행",
        direction: "Unknown"
      },
      {
        topic: "경영진 톤",
        previous: "비교 데이터 부족",
        current: "OPENAI_API_KEY 설정 후 판정",
        direction: "Unknown"
      },
      {
        topic: "Q&A 압박",
        previous: "비교 데이터 부족",
        current: "OPENAI_API_KEY 설정 후 판정",
        direction: "Unknown"
      }
    ],
    next_quarter_watchpoints: [
      "다음 분기 매출 가이던스가 컨센서스를 상회하는지",
      "마진 방향이 개선/악화되는지",
      "Q&A에서 반복되는 수요, 재고, 비용 압박이 완화되는지"
    ],
    score_rationale: {
      positive: ["티커 검색과 transcript 수집 흐름은 작동"],
      negative: ["LLM 분석, 컨센서스, 주가 반응 데이터는 아직 미연결"]
    },
    source_limits: "데모 모드 결과입니다. 공개 웹페이지 기반 수집은 프로덕션 서비스에서 출처 약관과 라이선스를 별도로 확인해야 합니다."
  };
}

function validateAnalyzeEventBody(body) {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid JSON body" };
  if (!normalizeTicker(body.ticker || "")) return { ok: false, error: "Ticker is required" };
  if (!body.event || typeof body.event !== "object") return { ok: false, error: "Event is required" };
  if (!body.event.sourceUrl || typeof body.event.sourceUrl !== "string") return { ok: false, error: "Event source URL is required" };
  if (!body.event.quarter || !body.event.fiscalYear) return { ok: false, error: "Event period is required" };
  return { ok: true };
}

function normalizeTicker(ticker) {
  return String(ticker || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, "");
}

async function fetchExternalText(url) {
  const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000), // 15초 제한 시간 설정
      headers: {
        "User-Agent": ua,
        Accept: "text/html,text/plain,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });
    if (!response.ok) {
      if (response.status === 403 || response.status === 429) {
        throw new Error(`외부 사이트(StockAnalysis)로부터 요청이 차단되었습니다 (상태 코드: ${response.status}). 잠시 후 다시 시도해 주세요.`);
      }
      throw new Error(`외부 페이지 요청 실패 (상태 코드: ${response.status})`);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === "TimeoutError") {
        throw new Error("외부 사이트(StockAnalysis) 요청 시간이 초과되었습니다. 네트워크 상태를 확인하거나 잠시 후 다시 시도해 주세요.");
      }
      throw error;
    }
    throw new Error(String(error));
  }
}

function assertAllowedStockAnalysisUrl(sourceUrl) {
  const parsed = new URL(sourceUrl);
  if (parsed.origin !== STOCK_ANALYSIS_ORIGIN || !parsed.pathname.includes("/transcripts/")) {
    throw new Error("허용되지 않은 transcript URL입니다.");
  }
}

function extractCompanyName(html, fallbackTicker) {
  const text = htmlToText(html).slice(0, 1600);
  const legalName = text.match(/([A-Z][A-Za-z0-9 .,&'-]+(?:Inc\.|Corporation|Corp\.|Company|Ltd\.|plc|N\.V\.|S\.A\.))\s+\(([A-Z0-9.-]+)\)/i);
  if (legalName?.[1]) return legalName[1].trim();
  const shortName = text.match(/([A-Z][A-Za-z0-9 .,&'-]+)\s+\(([A-Z0-9.-]+)\)/);
  return shortName?.[1]?.trim() || fallbackTicker;
}

function extractCardDate(cardHtml) {
  const text = htmlToText(cardHtml);
  const match = text.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}\b/);
  return match?.[0] || "";
}

function extractCardPreview(cardHtml) {
  const match = cardHtml.match(/<p[^>]*class="[^"]*text-base[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
  if (!match) return "";
  return htmlToText(match[1]).replace(/\s+/g, " ").trim();
}

function extractTranscriptDate(text) {
  const titleIndex = text.indexOf("Earnings Call:");
  const windowText = titleIndex >= 0 ? text.slice(titleIndex, titleIndex + 220) : text.slice(0, 2200);
  const match = windowText.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}\b/);
  return match?.[0] || "";
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<\/(p|div|h\d|li|section|article|br)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\r/g, "")
    .replace(/\n\s*\n+/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function firstMatch(text, regex) {
  const match = text.match(regex);
  return match?.[0]?.trim() || "";
}

function extractFirstSentence(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s/)
    .slice(0, 2)
    .join(" ")
    .slice(0, 500);
}

function extractOutputText(payload) {
  if (typeof payload.output_text === "string") return payload.output_text;
  const parts = [];
  for (const item of payload.output || []) {
    for (const content of item.content || []) {
      if (typeof content.text === "string") parts.push(content.text);
    }
  }
  return parts.join("");
}

function extractGeminiOutputText(payload) {
  const parts = [];
  for (const candidate of payload.candidates || []) {
    for (const part of candidate.content?.parts || []) {
      if (typeof part.text === "string") parts.push(part.text);
    }
  }
  return parts.join("");
}

async function serveStatic(pathname, res) {
  const cleanPath = pathname === "/" ? "/index.html" : pathname;
  const requested = normalize(join(PUBLIC_DIR, cleanPath));
  if (!requested.startsWith(PUBLIC_DIR)) return json(res, 403, { error: "Forbidden" });

  try {
    const content = await readFile(requested);
    const type = mimeTypes[extname(requested)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    res.end(content);
  } catch {
    const fallback = await readFile(join(PUBLIC_DIR, "index.html"));
    res.writeHead(200, { "Content-Type": mimeTypes[".html"] });
    res.end(fallback);
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 3_000_000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
