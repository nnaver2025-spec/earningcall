const tickerForm = document.querySelector("#ticker-form");
const tickerInput = document.querySelector("#ticker-input");
const symbolResults = document.querySelector("#symbol-results");
const apiStatus = document.querySelector("#api-status");
const activeUsersEl = document.querySelector("#active-users");
const dailyVisitorsEl = document.querySelector("#daily-visitors");
const companyTitle = document.querySelector("#company-title");
const eventsState = document.querySelector("#events-state");
const eventsList = document.querySelector("#events-list");
const yearFilter = document.querySelector("#year-filter");
const quarterFilter = document.querySelector("#quarter-filter");
const refreshButton = document.querySelector("#refresh-events");
const output = document.querySelector("#report-output");
const emptyReport = document.querySelector("#empty-report");
const copyButton = document.querySelector("#copy-report");

let currentTicker = "AAPL";
let currentCompany = "";
let allEvents = [];
let lastReportText = "";
let symbolSearchTimer = null;
let latestSymbolQuery = "";

checkStatus();
initStatsRotator();
initRecentTickers();
setInterval(checkStatus, 30000); // 30초마다 상태 및 실시간 방문자 수 갱신
loadEvents(currentTicker);

tickerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = new FormData(tickerForm).get("ticker").trim();
  if (!query) return;
  symbolResults.innerHTML = "";
  const match = await resolveSymbol(query);
  if (!match) {
    currentTicker = query.toUpperCase();
    loadEvents(currentTicker);
    return;
  }
  tickerInput.value = match.symbol;
  currentTicker = match.symbol;
  currentCompany = match.name;
  if (match.transcriptStatus !== "available") {
    showNoTranscriptState(match.symbol, match.name);
    return;
  }
  loadEvents(match.symbol);
});

tickerInput.addEventListener("input", () => {
  const query = tickerInput.value.trim();
  latestSymbolQuery = query;
  clearTimeout(symbolSearchTimer);
  if (query.length < 1) {
    symbolResults.innerHTML = "";
    return;
  }
  symbolResults.innerHTML = `<div class="symbol-state">검색 중...</div>`;
  symbolSearchTimer = setTimeout(() => searchSymbols(query), 220);
});

tickerInput.addEventListener("focus", () => {
  if (tickerInput.value.trim()) searchSymbols(tickerInput.value.trim());
});

// 외부 클릭 시 검색어 자동완성 상자 닫기
document.addEventListener("click", (event) => {
  if (!tickerInput.contains(event.target) && !symbolResults.contains(event.target)) {
    symbolResults.innerHTML = "";
  }
});

// ESC 키 입력 시 검색어 자동완성 상자 닫기
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    symbolResults.innerHTML = "";
  }
});

refreshButton.addEventListener("click", () => {
  loadEvents(currentTicker);
});

yearFilter.addEventListener("change", renderEvents);
quarterFilter.addEventListener("change", renderEvents);

copyButton.addEventListener("click", async () => {
  if (!lastReportText) return;
  await navigator.clipboard.writeText(lastReportText);
  copyButton.textContent = "복사됨";
  setTimeout(() => {
    copyButton.textContent = "복사";
  }, 1200);
});

async function checkStatus() {
  try {
    const response = await fetch("/api/status");
    const data = await response.json();
    if (apiStatus) {
      if (data.provider === "gemini") {
        apiStatus.textContent = `Gemini 연결됨`;
      } else if (data.provider === "openai") {
        apiStatus.textContent = `OpenAI 연결됨`;
      } else {
        apiStatus.textContent = "데모 모드";
      }
      apiStatus.classList.toggle("ready", data.provider !== "demo");
    }

    if (data.stats) {
      if (activeUsersEl) activeUsersEl.textContent = data.stats.activeUsers;
      if (dailyVisitorsEl) dailyVisitorsEl.textContent = data.stats.dailyVisitors;
    }
  } catch {
    if (apiStatus) {
      apiStatus.textContent = "서버 확인 실패";
    }
  }
}

function initStatsRotator() {
  const slides = document.querySelectorAll(".stat-slide");
  if (slides.length < 2) return;

  let currentIndex = 0;
  setInterval(() => {
    slides[currentIndex].classList.remove("active");
    currentIndex = (currentIndex + 1) % slides.length;
    slides[currentIndex].classList.add("active");
  }, 5000);
}

async function initRecentTickers() {
  const container = document.querySelector("#recent-tickers-list");
  if (!container) return;

  const renderChips = (tickers) => {
    container.innerHTML = "";
    tickers.forEach(ticker => {
      const chip = document.createElement("span");
      chip.className = "ticker-chip";
      chip.textContent = ticker;
      chip.addEventListener("click", () => {
        tickerInput.value = ticker;
        if (typeof tickerForm.requestSubmit === "function") {
          tickerForm.requestSubmit();
        } else {
          tickerForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
        }
      });
      container.appendChild(chip);
    });
  };

  try {
    const res = await fetch("/api/recent-tickers");
    const data = await res.json();
    if (data && data.ok && data.tickers && data.tickers.length > 0) {
      renderChips(data.tickers);
    } else {
      renderChips(["NVDA", "TSLA", "AAPL", "MSFT", "AMZN"]);
    }
  } catch (err) {
    console.error("Failed to load recent tickers:", err);
    renderChips(["NVDA", "TSLA", "AAPL", "MSFT", "AMZN"]);
  }
}


async function searchSymbols(query) {
  latestSymbolQuery = query;
  try {
    const response = await fetch(`/api/symbols?q=${encodeURIComponent(query)}&limit=10`);
    const data = await response.json();
    if (query !== latestSymbolQuery) return;
    if (!response.ok) throw new Error(data.error || "검색에 실패했습니다.");
    renderSymbolResults(data.results || [], query);
  } catch (error) {
    symbolResults.innerHTML = `<div class="symbol-state">${escapeHtml(error.message)}</div>`;
  }
}

async function resolveSymbol(query) {
  try {
    const response = await fetch(`/api/symbols?q=${encodeURIComponent(query)}&limit=10`);
    const data = await response.json();
    if (!response.ok) return null;
    const results = data.results || [];
    const normalized = query.trim().toUpperCase();
    return results.find((item) => item.symbol === normalized) ||
      results.find((item) => item.transcriptStatus === "available") ||
      results[0] ||
      null;
  } catch {
    return null;
  }
}

function renderSymbolResults(results, query) {
  if (!results.length) {
    symbolResults.innerHTML = `
      <div class="symbol-state">
        <strong>${escapeHtml(query)}</strong>와 일치하는 미국 상장 티커를 찾지 못했습니다.
      </div>
    `;
    return;
  }

  symbolResults.innerHTML = results.map((item) => `
    <button type="button" class="symbol-option" data-symbol="${escapeHtml(item.symbol)}" data-name="${escapeHtml(item.name)}" data-status="${escapeHtml(item.transcriptStatus)}">
      <span class="symbol-main">
        <strong>${escapeHtml(item.symbol)}</strong>
        <span>${escapeHtml(item.name)}</span>
      </span>
      <span class="symbol-meta">
        <span>${escapeHtml(item.exchange)}</span>
        <span>${escapeHtml(item.type)}</span>
        <b class="${item.transcriptStatus === "available" ? "has-transcript" : "no-transcript"}">
          ${item.transcriptStatus === "available" ? "Transcript 있음" : "Transcript 없음"}
        </b>
      </span>
    </button>
  `).join("");

  for (const button of symbolResults.querySelectorAll(".symbol-option")) {
    button.addEventListener("click", () => {
      const symbol = button.dataset.symbol;
      const name = button.dataset.name;
      const status = button.dataset.status;
      tickerInput.value = symbol;
      currentTicker = symbol;
      currentCompany = name;
      symbolResults.innerHTML = "";

      if (status !== "available") {
        showNoTranscriptState(symbol, name);
        return;
      }
      loadEvents(symbol);
    });
  }
}

function showNoTranscriptState(symbol, name) {
  allEvents = [];
  eventsList.innerHTML = "";
  updateFilters([]);
  companyTitle.textContent = `${name || symbol} (${symbol})`;
  eventsState.classList.remove("hidden");
  eventsState.innerHTML = `
    <strong>${escapeHtml(symbol)}는 상장 티커로 확인됐지만 transcript 데이터가 없습니다.</strong>
    <span>이 경우 회사 IR 페이지나 PDF/TXT transcript를 따로 넣는 업로드 기능을 붙여서 분석할 수 있습니다.</span>
  `;
  output.classList.add("hidden");
  emptyReport.classList.remove("hidden");
}

async function loadEvents(ticker) {
  setEventsLoading(`${ticker} 어닝콜을 찾는 중입니다.`);
  output.classList.add("hidden");
  emptyReport.classList.remove("hidden");

  try {
    const response = await fetch(`/api/transcripts?ticker=${encodeURIComponent(ticker)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "어닝콜 목록을 불러오지 못했습니다.");

    currentTicker = data.ticker;
    currentCompany = data.companyName || data.ticker;
    allEvents = data.events || [];
    companyTitle.textContent = `${currentCompany} (${currentTicker})`;
    updateFilters(allEvents);
    renderEvents();
  } catch (error) {
    allEvents = [];
    eventsList.innerHTML = "";
    updateFilters([]);
    eventsState.classList.remove("hidden");
    eventsState.innerHTML = `
      <strong>${escapeHtml(ticker)}의 transcript 목록을 찾지 못했습니다.</strong>
      <span>상장 티커라도 공개 transcript가 없을 수 있습니다. 위 검색 자동완성에서 보유 여부를 확인하거나, 다른 티커를 선택하세요.</span>
    `;
  }
}

function setEventsLoading(message) {
  companyTitle.textContent = "검색 중";
  eventsList.innerHTML = "";
  eventsState.classList.remove("hidden");
  eventsState.textContent = message;
}

function updateFilters(events) {
  const years = [...new Set(events.map((event) => String(event.fiscalYear)))].sort((a, b) => Number(b) - Number(a));
  yearFilter.innerHTML = `<option value="all">전체</option>${years.map((year) => `<option value="${year}">${year}</option>`).join("")}`;
  quarterFilter.value = "all";
}

function renderEvents() {
  const year = yearFilter.value;
  const quarter = quarterFilter.value;
  const filtered = allEvents.filter((event) => {
    const yearMatch = year === "all" || String(event.fiscalYear) === year;
    const quarterMatch = quarter === "all" || event.quarter === quarter;
    return yearMatch && quarterMatch;
  });

  eventsList.innerHTML = "";
  if (!filtered.length) {
    eventsState.classList.remove("hidden");
    eventsState.textContent = "조건에 맞는 어닝콜이 없습니다.";
    return;
  }

  eventsState.classList.add("hidden");
  eventsList.innerHTML = filtered.map(renderEventCard).join("");

  for (const button of eventsList.querySelectorAll("[data-event-index]")) {
    button.addEventListener("click", () => {
      const event = filtered[Number(button.dataset.eventIndex)];
      analyzeEvent(event, button);
    });
  }
}

function renderEventCard(event, index) {
  return `
    <article class="event-card">
      <div class="event-head">
        <div>
          <strong>${escapeHtml(event.quarter)} ${escapeHtml(event.fiscalYear)}</strong>
          <span>${escapeHtml(event.callDate || "날짜 미상")}</span>
        </div>
        <button type="button" class="secondary-button" data-event-index="${index}">분석</button>
      </div>
      <p>${escapeHtml(event.preview || "요약 미제공")}</p>
      <a href="${escapeHtml(event.sourceUrl)}" target="_blank" rel="noreferrer">원문 보기</a>
    </article>
  `;
}

async function analyzeEvent(event, button) {
  button.disabled = true;
  button.textContent = "분석 중";
  emptyReport.classList.add("hidden");
  output.classList.remove("hidden");
  output.innerHTML = `
    <div class="loading-report">
      <div class="loading-spinner"></div>
      <div class="loading-text">AI가 실시간 어닝콜 데이터를 분석하여 핵심 리포트를 생성하고 있습니다...</div>
    </div>
  `;

  try {
    const response = await fetch("/api/analyze-event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticker: currentTicker,
        companyName: currentCompany,
        event
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "분석에 실패했습니다.");
    renderReportBrief(data.report, data.mode, data.model, data.source);
  } catch (error) {
    renderError(error);
  } finally {
    button.disabled = false;
    button.textContent = "분석";
  }
}

function renderReportBrief(report, mode, model, source) {
  const scoreClass = report.quality_score.score >= 7 ? "good" : report.quality_score.score >= 5 ? "neutral" : "weak";
  const tone = report.management_tone || { label: "Unknown", summary: "Tone data unavailable", evidence: [] };
  const guidanceChange = report.guidance_change || { summary: report.guidance || "N/A", direction: "Unknown", evidence: [] };
  const takeaways = buildBriefTakeaways(report, guidanceChange, tone);

  // 2번: 가이던스 및 경영진 톤 헤드라인 강조용 클래스 가공
  const toneLower = (tone.label || "unknown").toLowerCase();
  const toneClass = `tone-badge-${toneLower}`;
  
  const guidanceLower = (guidanceChange.direction || "unknown").toLowerCase();
  const guidanceClass = `guidance-badge-${guidanceLower}`;
  
  const guidanceIcon = guidanceChange.direction === "상향" || guidanceChange.direction === "Up" ? "📈" : 
                       guidanceChange.direction === "하향" || guidanceChange.direction === "Down" ? "📉" : "📊";

  output.innerHTML = `
    <article class="brief">
      <header class="brief-header">
        <div>
          <p class="eyebrow">${escapeHtml(report.company_name)}</p>
          <h3>${escapeHtml(report.ticker)} ${escapeHtml(report.period)} Earnings Brief</h3>
          <p>${escapeHtml(report.session)} · ${escapeHtml(providerLabel(mode, model))}</p>
        </div>
        <div class="brief-meta">
          <span class="score-pill ${scoreClass}">🎯 ${report.quality_score.score}/10</span>
          <span class="${toneClass}">🗣 ${escapeHtml(tone.label)}</span>
          <span class="${guidanceClass}">${guidanceIcon} ${escapeHtml(guidanceChange.direction)}</span>
        </div>
      </header>

      <section class="brief-takeaways">
        <h4>Key Takeaways</h4>
        <ol>
          ${takeaways.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
        </ol>
      </section>

      <section class="brief-snapshot">
        ${briefMetric("Quality", `${report.quality_score.score}/10`, report.quality_score.label)}
        ${briefMetric("Tone", tone.label, tone.summary)}
        ${briefMetric("Guidance", guidanceChange.direction, guidanceChange.summary)}
      </section>

      <section class="brief-section">
        <h4>Surprise Points</h4>
        ${renderBriefSurprises(report.surprise_points)}
      </section>

      <section class="brief-section">
        <h4>Guidance</h4>
        <p>${escapeHtml(report.guidance)}</p>
        ${renderBriefEvidence(guidanceChange.evidence)}
      </section>

      <section class="brief-section">
        <h4>Q&A Summary</h4>
        ${renderBriefQa(report.qa)}
      </section>

      <section class="brief-section">
        <h4>What Changed</h4>
        ${renderBriefChanges(report.changed_from_prior)}
      </section>

      <section class="brief-section">
        <h4>핵심 KPI 비교</h4>
        ${renderKpiTable(report.kpis)}
      </section>

      <section class="brief-section">
        <h4>Risks & Pressure Points</h4>
        ${renderBriefPressure(report.qa_pressure_points)}
      </section>

      <section class="brief-section">
        <h4>Next Watch</h4>
        ${renderBriefBullets(report.next_quarter_watchpoints)}
      </section>

      <section class="brief-section brief-footnote">
        <h4>Score Rationale</h4>
        <p><strong>Positive:</strong> ${escapeHtml(report.score_rationale.positive.join(" / ") || "N/A")}</p>
        <p><strong>Negative:</strong> ${escapeHtml(report.score_rationale.negative.join(" / ") || "N/A")}</p>
        <p class="fine-print">${escapeHtml(report.source_limits)}</p>
        <p class="fine-print">Source: <a href="${escapeHtml(source?.url || "#")}" target="_blank" rel="noreferrer">${escapeHtml(source?.provider || "source")}</a></p>
      </section>
    </article>
  `;

  lastReportText = toPlainTextV2(report);
}

function buildBriefTakeaways(report, guidanceChange, tone) {
  const items = [];
  if (report.one_line_conclusion) items.push(report.one_line_conclusion);
  if (guidanceChange.summary) items.push(`가이던스: ${guidanceChange.summary}`);
  if (report.surprise_points?.[0]) items.push(`${report.surprise_points[0].title}: ${report.surprise_points[0].detail}`);
  if (items.length < 3 && tone.summary) items.push(`경영진 톤: ${tone.summary}`);
  return items.slice(0, 3);
}

function briefMetric(label, value, detail) {
  return `
    <div class="brief-metric">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value || "N/A")}</strong>
      <p>${escapeHtml(detail || "")}</p>
    </div>
  `;
}

function renderBriefResults(results) {
  const safe = results || {};
  const rows = [
    ["EPS Non-GAAP", safe.eps_non_gaap || "N/A"],
    ["EPS GAAP", safe.eps_gaap || "N/A"],
    ["Revenue", safe.revenue || "N/A"],
    ["Estimate / YoY", `${safe.revenue_estimate || "N/A"} / ${safe.revenue_yoy || "N/A"}`]
  ];
  return `
    <dl class="brief-results">
      ${rows.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}
    </dl>
    <p class="fine-print">${escapeHtml(safe.note || "")}</p>
  `;
}

function renderKpiTable(kpis) {
  const safeKpis = Array.isArray(kpis) && kpis.length ? kpis : [];
  if (!safeKpis.length) return `<p>KPI 데이터 없음</p>`;

  // 변동률 뱃지 스타일 결정
  const changeBadge = (change) => {
    if (!change || change === "N/A") return `<span class="kpi-change kpi-na">${escapeHtml(change || "N/A")}</span>`;
    const isPositive = change.includes("+") || (!change.includes("-") && !change.includes("감소") && !change.includes("하락"));
    const isNegative = change.includes("-") || change.includes("감소") || change.includes("하락");
    const cls = isNegative ? "kpi-down" : isPositive ? "kpi-up" : "kpi-na";
    return `<span class="kpi-change ${cls}">${escapeHtml(change)}</span>`;
  };

  return `
    <div class="kpi-table-wrap">
      <table class="kpi-table">
        <thead>
          <tr>
            <th>지표</th>
            <th>현분기</th>
            <th>전분기</th>
            <th>변동</th>
          </tr>
        </thead>
        <tbody>
          ${safeKpis.map((kpi) => `
            <tr>
              <td class="kpi-metric">${escapeHtml(kpi.metric || "N/A")}</td>
              <td class="kpi-current">${escapeHtml(kpi.current || "N/A")}</td>
              <td class="kpi-prior">${escapeHtml(kpi.prior || "N/A")}</td>
              <td>${changeBadge(kpi.change)}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderBriefBullets(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : ["N/A"];
  return `<ul class="brief-list">${safeItems.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function renderBriefSurprises(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderBriefBullets(["서프라이즈 포인트 없음"]);
  return `
    <div class="brief-surprise-list">
      ${safeItems.map((item) => `
        <div>
          <strong>${escapeHtml(item.title)}</strong>
          <p>${escapeHtml(item.detail)}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function renderBriefEvidence(items = []) {
  if (!Array.isArray(items) || !items.length) return "";
  return `
    <div class="brief-evidence">
      <span>Evidence</span>
      ${renderBriefBullets(items)}
    </div>
  `;
}

function renderBriefChanges(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderBriefBullets(["전분기 비교 데이터 없음"]);
  return `
    <div class="brief-change-list">
      ${safeItems.map((item) => `
        <div>
          <strong>${escapeHtml(item.topic)} <span>${escapeHtml(item.direction)}</span></strong>
          <p><b>Prior:</b> ${escapeHtml(item.previous)}</p>
          <p><b>Current:</b> ${escapeHtml(item.current)}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function renderBriefPressure(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderBriefBullets(["Q&A 압박 포인트 없음"]);
  return `
    <div class="brief-pressure-list">
      ${safeItems.map((item) => `
        <div>
          <strong>${escapeHtml(item.topic)}</strong>
          <p>${escapeHtml(item.why_it_matters)}</p>
          <span>${escapeHtml(item.management_answer_quality)}</span>
        </div>
      `).join("")}
    </div>
  `;
}

function renderBriefQa(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderBriefBullets(["Q&A 데이터 없음"]);
  return `
    <div class="brief-qa">
      ${safeItems.map((item, index) => `
        <div>
          <strong>Q${index + 1}. ${escapeHtml(item.topic)}</strong>
          <p><b>Question:</b> ${escapeHtml(item.question)}</p>
          <p><b>Answer:</b> ${escapeHtml(item.answer)}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function renderReportV2(report, mode, model, source) {
  const scoreClass = report.quality_score.score >= 7 ? "good" : report.quality_score.score >= 5 ? "neutral" : "weak";
  const tone = report.management_tone || { label: "Unknown", summary: "톤 데이터 없음", evidence: [] };
  const guidanceChange = report.guidance_change || { summary: report.guidance || "N/A", direction: "Unknown", evidence: [] };

  output.innerHTML = `
    <header class="report-header report-header-v2">
      <div>
        <p class="eyebrow">${escapeHtml(report.company_name)}</p>
        <h3>📊 ${escapeHtml(report.ticker)} 실적발표 (${escapeHtml(report.period)})</h3>
        <p>세션: ${escapeHtml(report.session)}</p>
      </div>
      <div class="score-stack">
        <span class="score-pill ${scoreClass}">🎯 ${report.quality_score.score}/10 ${escapeHtml(report.quality_score.label)}</span>
        <span class="score-pill neutral">톤: ${escapeHtml(tone.label)}</span>
      </div>
    </header>

    <section class="summary-strip" aria-label="핵심 요약">
      ${summaryTile("이번 분기 한 줄 결론", report.one_line_conclusion || report.management_message)}
      ${summaryTile("퀄리티 점수", `${report.quality_score.score}/10 · ${report.quality_score.label}`)}
      ${summaryTile("경영진 톤", `${tone.label} · ${tone.summary}`)}
      ${summaryTile("주가 반응 원인", `${report.stock_reaction.reaction} · ${report.stock_reaction.reason}`)}
    </section>

    <section class="insight-grid" aria-label="핵심 카드">
      ${insightCard("실적 vs 컨센서스", `
        <ul class="metric-list single">
          <li><span>EPS (Non-GAAP)</span><strong>${escapeHtml(report.earnings_vs_consensus.eps_non_gaap)}</strong></li>
          <li><span>EPS (GAAP)</span><strong>${escapeHtml(report.earnings_vs_consensus.eps_gaap)}</strong></li>
          <li><span>매출</span><strong>${escapeHtml(report.earnings_vs_consensus.revenue)}</strong></li>
          <li><span>예상 / YoY</span><strong>${escapeHtml(report.earnings_vs_consensus.revenue_estimate)} / ${escapeHtml(report.earnings_vs_consensus.revenue_yoy)}</strong></li>
        </ul>
        <p class="fine-print">* ${escapeHtml(report.earnings_vs_consensus.note)}</p>
      `)}
      ${insightCard("가이던스 변화", `
        <span class="direction-pill">${escapeHtml(guidanceChange.direction)}</span>
        <p>${escapeHtml(guidanceChange.summary)}</p>
        ${renderTextList(guidanceChange.evidence)}
      `)}
      ${insightCard("핵심 KPI", `
        <ul class="bullet-list compact-list">
          ${report.kpis.map((item) => typeof item === "string" ? `<li>${escapeHtml(item)}</li>` : `<li><strong>${escapeHtml(item.metric)}:</strong> ${escapeHtml(item.current)} (전분기: ${escapeHtml(item.prior)}, ${escapeHtml(item.change)})</li>`).join("")}
        </ul>
      `)}
    </section>

    ${section("🗣 경영진 핵심 메시지", `<p>${escapeHtml(report.management_message)}</p>`)}
    ${section("🔥 서프라이즈 포인트", `
      <ul class="bullet-list">
        ${report.surprise_points.map((item) => `<li><strong>[${escapeHtml(item.title)}]</strong> ${escapeHtml(item.detail)}</li>`).join("")}
      </ul>
    `)}

    <section class="deep-dive">
      <h3>딥다이브</h3>
      <details open>
        <summary>Q&A 압박 포인트</summary>
        <div class="detail-body">${renderPressurePoints(report.qa_pressure_points)}</div>
      </details>
      <details>
        <summary>이전 분기 대비 달라진 말</summary>
        <div class="detail-body">${renderPriorChanges(report.changed_from_prior)}</div>
      </details>
      <details>
        <summary>다음 분기 체크포인트</summary>
        <div class="detail-body">${renderTextList(report.next_quarter_watchpoints)}</div>
      </details>
      <details>
        <summary>Q&A 원문형 요약</summary>
        <div class="detail-body">
          <div class="qa-list">
            ${report.qa.map((item, index) => `
              <div class="qa-item">
                <strong>Q${index + 1}: ${escapeHtml(item.topic)}</strong>
                <p>- 질문: ${escapeHtml(item.question)}</p>
                <p>- 답변: ${escapeHtml(item.answer)}</p>
              </div>
            `).join("")}
          </div>
        </div>
      </details>
      <details>
        <summary>점수 근거와 출처</summary>
        <div class="detail-body">
          <p><strong>가점:</strong> ${escapeHtml(report.score_rationale.positive.join(" / ") || "N/A")}</p>
          <p><strong>감점:</strong> ${escapeHtml(report.score_rationale.negative.join(" / ") || "N/A")}</p>
          <p class="fine-print">${escapeHtml(report.source_limits)}</p>
          <p class="fine-print">분석 상태: ${escapeHtml(providerLabel(mode, model))} · 원문 출처: <a href="${escapeHtml(source?.url || "#")}" target="_blank" rel="noreferrer">${escapeHtml(source?.provider || "source")}</a></p>
        </div>
      </details>
    </section>
  `;

  lastReportText = toPlainTextV2(report);
}

function summaryTile(label, value) {
  return `
    <div class="summary-tile">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value || "N/A")}</strong>
    </div>
  `;
}

function insightCard(title, content) {
  return `
    <article class="insight-card">
      <h3>${escapeHtml(title)}</h3>
      ${content}
    </article>
  `;
}

function renderTextList(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : ["N/A"];
  return `
    <ul class="bullet-list compact-list">
      ${safeItems.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
    </ul>
  `;
}

function renderPressurePoints(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderTextList(["Q&A 압박 포인트 없음"]);
  return `
    <div class="qa-list">
      ${safeItems.map((item) => `
        <div class="qa-item">
          <strong>${escapeHtml(item.topic)}</strong>
          <p>- 왜 중요한가: ${escapeHtml(item.why_it_matters)}</p>
          <p>- 답변 품질: ${escapeHtml(item.management_answer_quality)}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function renderPriorChanges(items = []) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  if (!safeItems.length) return renderTextList(["전분기 비교 데이터 없음"]);
  return `
    <div class="change-list">
      ${safeItems.map((item) => `
        <div class="change-item">
          <strong>${escapeHtml(item.topic)} <span>${escapeHtml(item.direction)}</span></strong>
          <p><b>이전:</b> ${escapeHtml(item.previous)}</p>
          <p><b>이번:</b> ${escapeHtml(item.current)}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function toPlainTextV2(report) {
  const pressure = (report.qa_pressure_points || []).map((item) => `- ${item.topic}: ${item.why_it_matters} / 답변 품질: ${item.management_answer_quality}`).join("\n");
  const changes = (report.changed_from_prior || []).map((item) => `- ${item.topic}: ${item.previous} → ${item.current} (${item.direction})`).join("\n");
  const watchpoints = (report.next_quarter_watchpoints || []).map((item) => `- ${item}`).join("\n");
  return `${toPlainText(report)}

경영진 톤
${report.management_tone?.label || "Unknown"} - ${report.management_tone?.summary || "N/A"}

가이던스 변화
${report.guidance_change?.direction || "Unknown"} - ${report.guidance_change?.summary || "N/A"}

Q&A 압박 포인트
${pressure || "N/A"}

이전 분기 대비 달라진 말
${changes || "N/A"}

다음 분기 체크포인트
${watchpoints || "N/A"}`;
}

function renderReport(report, mode, model, source) {
  const scoreClass = report.quality_score.score >= 7 ? "good" : report.quality_score.score >= 5 ? "neutral" : "weak";
  output.innerHTML = `
    <header class="report-header">
      <div>
        <p class="eyebrow">${escapeHtml(report.company_name)}</p>
        <h3>📊 ${escapeHtml(report.ticker)} 실적발표 (${escapeHtml(report.period)})</h3>
        <p>세션: ${escapeHtml(report.session)}</p>
      </div>
      <div class="score-stack">
        <span class="score-pill ${scoreClass}">🎯 ${report.quality_score.score}/10 ${escapeHtml(report.quality_score.label)}</span>
        <span class="score-pill neutral">주가 반응: ${escapeHtml(report.stock_reaction.reaction)}</span>
      </div>
    </header>

    ${section("📮 기업 개요", `<p>${escapeHtml(report.company_overview)}</p>`)}
    ${section("📊 핵심 실적 vs 컨센서스", `
      <ul class="metric-list">
        <li><span>EPS (Non-GAAP)</span><strong>${escapeHtml(report.earnings_vs_consensus.eps_non_gaap)}</strong></li>
        <li><span>EPS (GAAP)</span><strong>${escapeHtml(report.earnings_vs_consensus.eps_gaap)}</strong></li>
        <li><span>매출</span><strong>${escapeHtml(report.earnings_vs_consensus.revenue)}</strong></li>
        <li><span>예상 / YoY</span><strong>${escapeHtml(report.earnings_vs_consensus.revenue_estimate)} / ${escapeHtml(report.earnings_vs_consensus.revenue_yoy)}</strong></li>
      </ul>
      <p class="fine-print">* ${escapeHtml(report.earnings_vs_consensus.note)}</p>
    `)}
    ${section("🗣 경영진 핵심 메시지", `<p>${escapeHtml(report.management_message)}</p>`)}
    ${section("🔥 서프라이즈 포인트", `
      <ul class="bullet-list">
        ${report.surprise_points.map((item) => `<li><strong>[${escapeHtml(item.title)}]</strong> ${escapeHtml(item.detail)}</li>`).join("")}
        <li><strong>[주가 반응 원인]</strong> ${escapeHtml(report.stock_reaction.reason)}</li>
      </ul>
    `)}
    ${section("📝 핵심 KPI 비교", `
      <ul class="bullet-list compact-list">
        ${report.kpis.map((item) => typeof item === "string" ? `<li>${escapeHtml(item)}</li>` : `<li><strong>${escapeHtml(item.metric)}:</strong> ${escapeHtml(item.current)} (전분기: ${escapeHtml(item.prior)}, ${escapeHtml(item.change)})</li>`).join("")}
      </ul>
    `)}
    ${section("🚀 가이던스", `<p>${escapeHtml(report.guidance)}</p>`)}
    ${section("📞 Q&A 요약", `
      <div class="qa-list">
        ${report.qa.map((item, index) => `
          <div class="qa-item">
            <strong>Q${index + 1}: ${escapeHtml(item.topic)}</strong>
            <p>- 질문: ${escapeHtml(item.question)}</p>
            <p>- 답변: ${escapeHtml(item.answer)}</p>
          </div>
        `).join("")}
      </div>
    `)}
    ${section("🧮 점수 근거", `
      <p><strong>가점:</strong> ${escapeHtml(report.score_rationale.positive.join(" / ") || "N/A")}</p>
      <p><strong>감점:</strong> ${escapeHtml(report.score_rationale.negative.join(" / ") || "N/A")}</p>
      <p class="fine-print">${escapeHtml(report.source_limits)}</p>
      <p class="fine-print">분석 상태: ${escapeHtml(providerLabel(mode, model))} · 원문 출처: <a href="${escapeHtml(source?.url || "#")}" target="_blank" rel="noreferrer">${escapeHtml(source?.provider || "source")}</a></p>
    `)}
  `;

  lastReportText = toPlainText(report);
}

function renderError(error) {
  output.innerHTML = `
    <section class="report-section">
      <h3>분석 실패</h3>
      <p>${escapeHtml(error.message)}</p>
    </section>
  `;
}

function providerLabel(mode, model) {
  if (mode === "gemini") return `Gemini ${model || ""}`.trim();
  if (mode === "openai") return `OpenAI ${model || ""}`.trim();
  return "데모 모드";
}

function section(title, content) {
  return `<section class="report-section"><h3>${title}</h3>${content}</section>`;
}

function toPlainText(report) {
  const surprise = report.surprise_points.map((item) => `- [${item.title}]: ${item.detail}`).join("\n");
  const kpis = report.kpis.map((item) => typeof item === "string" ? `- ${item}` : `- ${item.metric}: ${item.current} (전분기: ${item.prior}, ${item.change})`).join("\n");
  const qa = report.qa.map((item, index) => `Q${index + 1}: ${item.topic}\n- 질문: ${item.question}\n- 답변: ${item.answer}`).join("\n\n");
  return `📊 ${report.ticker} 실적발표 (${report.period})
세션: ${report.session}

🎯 퀄리티 점수: ${report.quality_score.score}/10 ${report.quality_score.label}
주가 반응: ${report.stock_reaction.reaction}

📮 기업 개요
${report.company_overview}

📊 핵심 실적 vs 컨센서스
- EPS (Non-GAAP): ${report.earnings_vs_consensus.eps_non_gaap}
- EPS (GAAP): ${report.earnings_vs_consensus.eps_gaap}
- 매출: ${report.earnings_vs_consensus.revenue} (예상 ${report.earnings_vs_consensus.revenue_estimate}, YoY ${report.earnings_vs_consensus.revenue_yoy})
* ${report.earnings_vs_consensus.note}

🗣 경영진 핵심 메시지
${report.management_message}

🔥 서프라이즈 포인트
${surprise}
- 주가 반응 원인: ${report.stock_reaction.reason}

📝 특이사항 & 핵심 KPI
${kpis}

🚀 가이던스
${report.guidance}

📞 Q&A 요약
${qa}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
