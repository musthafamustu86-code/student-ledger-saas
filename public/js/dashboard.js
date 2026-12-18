// Dashboard: one stats row (institution_stats) for totals and chart, plus
// the balance leaderboard, the latest transactions and the running cash flow.
import { supabase, fail, fetchAll, mapTx } from "./db.js";
import { esc, formatINR, formatNumber, MONTHS, todayStr, fmtDate, fmtTime, waLink } from "./utils.js";
import { icon, countUp, staggerIn, friendlyError, errorState, emptyState } from "./ui.js";
import { txMessage } from "./ledger.js";
import { state } from "./state.js";

let chart = null;
let themeListener = null;
let timers = [];
let aliveFlag = false;

const RT_LIMIT = 500;     // latest transactions shown in "Recent transactions"
const FLOW_LIMIT = 500;   // oldest entries used for the running balance
const REFRESH_MS = 20000;

export function cleanup() {
  aliveFlag = false;
  chart?.destroy();
  chart = null;
  if (themeListener) document.removeEventListener("themechange", themeListener);
  themeListener = null;
  timers.forEach((t) => clearInterval(t));
  timers = [];
}

function header(name) {
  return `<div class="flex items-end justify-between gap-3 flex-wrap" style="margin-bottom:1.25rem">
    <div>
      <div class="text-muted" style="font-size:.85rem">Welcome back${name ? ", " + esc(name) : ""}</div>
      <h1 class="page-title">Dashboard</h1>
    </div>
    <div class="flex gap-2">
      <a class="btn btn-ghost" href="#/students">${icon("users", "w-4 h-4")} Students</a>
      <a class="btn btn-primary" href="#/students?add=1">${icon("plus", "w-4 h-4")} Add student</a>
    </div>
  </div>`;
}

function statCard({ label, id, iconName, tone, extra = "" }) {
  const toneStyle =
    tone === "pos" ? "background:var(--pos-soft);color:var(--pos)"
    : tone === "neg" ? "background:var(--neg-soft);color:var(--neg)"
    : "background:var(--accent-soft);color:var(--accent)";
  return `<div class="card card-pad card-hover" data-reveal>
    <div class="flex items-center justify-between">
      <span class="stat-label">${label}</span>
      <span class="stat-icon" style="${toneStyle}">${icon(iconName, "w-4 h-4")}</span>
    </div>
    <div class="stat-value money" id="${id}">–</div>
    ${extra}
  </div>`;
}

/** depositsByDay keys look like d20261116 */
function buildSeries(map, mode) {
  const labels = [];
  const values = [];
  const now = new Date();
  if (mode === "daily") {
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = "d" + todayStr(d).replaceAll("-", "");
      labels.push(`${d.getDate()} ${MONTHS[d.getMonth()]}`);
      values.push(Number(map[key]) || 0);
    }
  } else {
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const prefix = "d" + todayStr(d).replaceAll("-", "").slice(0, 6);
      let sum = 0;
      for (const k in map) if (k.startsWith(prefix)) sum += Number(map[k]) || 0;
      labels.push(`${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`);
      values.push(sum);
    }
  }
  return { labels, values };
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawChart(canvas, map, mode) {
  chart?.destroy();
  chart = null;
  if (typeof Chart === "undefined") {
    canvas.parentElement.innerHTML = `<p class="text-muted" style="padding:2rem;text-align:center">The chart library could not be loaded (check your internet connection).</p>`;
    return;
  }
  const { labels, values } = buildSeries(map, mode);
  const green = cssVar("--pos") || "#15803d";
  const text = cssVar("--muted") || "#667085";
  const grid = cssVar("--line") || "rgba(0,0,0,.08)";
  const ctx = canvas.getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, 0, canvas.height || 300);
  grad.addColorStop(0, green + "66");
  grad.addColorStop(1, green + "05");

  chart = new Chart(ctx, {
    type: mode === "daily" ? "line" : "bar",
    data: {
      labels,
      datasets: [{
        label: "Deposits",
        data: values,
        borderColor: green,
        backgroundColor: mode === "daily" ? grad : green + "cc",
        borderWidth: 2,
        fill: mode === "daily",
        tension: 0.35,
        pointRadius: 0,
        pointHoverRadius: 4,
        borderRadius: 6,
        maxBarThickness: 34,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      animation: { duration: 650 },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => ` Deposits: ${formatINR(c.parsed.y)}` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: text, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } },
        y: {
          beginAtZero: true,
          grid: { color: grid },
          border: { display: false },
          ticks: { color: text, callback: (v) => "₹" + formatNumber(v) },
        },
      },
    },
  });
}

// ---- Summary helpers ------------------------------------------------------------
function mapStats(r) {
  if (!r) return {};
  return {
    totalStudents: Number(r.total_students) || 0,
    archivedStudents: Number(r.archived_students) || 0,
    totalDeposits: Number(r.total_deposits) || 0,
    totalWithdrawals: Number(r.total_withdrawals) || 0,
    netBalance: Number(r.net_balance) || 0,
    txCount: Number(r.tx_count) || 0,
    depositsByDay: r.deposits_by_day || {},
    updatedAt: r.updated_at || null,
  };
}

async function fetchStats() {
  const { data, error } = await supabase
    .from("institution_stats")
    .select("*")
    .eq("institution_id", state.institution.id)
    .maybeSingle();
  if (error) throw fail(error);
  return mapStats(data);
}

async function fetchStudentMap() {
  const rows = await fetchAll(() =>
    supabase.from("students").select("id,name,grade,phone,archived").eq("institution_id", state.institution.id).order("id")
  );
  const m = new Map();
  rows.forEach((s) => m.set(s.id, { name: s.name || "Student", grade: s.grade || "", phone: s.phone || "", archived: !!s.archived }));
  return m;
}

async function loadLeaderboard() {
  return fetchAll(() =>
    supabase
      .from("students")
      .select("id,name,grade,phone,balance,archived")
      .eq("institution_id", state.institution.id)
      .eq("archived", false)
      .order("balance", { ascending: false })
      .order("name_lower", { ascending: true })
      .order("id")
  );
}

async function loadRecent() {
  const { data, error } = await supabase
    .from("transactions")
    .select("*")
    .eq("institution_id", state.institution.id)
    .order("tx_date", { ascending: false })
    .order("tx_time", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(RT_LIMIT);
  if (error) throw fail(error);
  return (data || []).map(mapTx);
}

// ---- Balance leaderboard + recent transactions ------------------------------------
const ROW = "display:grid;align-items:center;gap:.15rem .7rem;padding:.72rem 1.25rem;border-top:1px solid var(--line);color:inherit;text-decoration:none";

function lbRow(s, i) {
  return `<a class="lbrow" href="#/student/${encodeURIComponent(s.id)}" aria-label="Open ${esc(s.name)}"
      style="${ROW};grid-template-columns:1.6rem minmax(0,1fr) auto">
    <span class="lb-rank" style="font-size:.8rem;font-weight:600;color:${i < 3 ? "var(--accent)" : "var(--muted)"};text-align:center">${i + 1}</span>
    <span style="min-width:0">
      <span class="lb-name" style="display:block;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.name)}</span>
      <span class="lb-sub" style="display:block;font-size:.75rem;color:var(--muted)">${s.grade ? "Class " + esc(s.grade) : "No class"}</span>
    </span>
    <span class="lb-amt money" style="text-align:right;font-weight:600">${formatINR(s.balance)}</span>
  </a>`;
}

function rtRow(t) {
  const dep = t.type === "deposit";
  const detail = dep ? t.note : t.reason;
  const when = `${esc(fmtDate(t.date))} · ${esc(fmtTime(t.time))}`;
  const meta = detail ? `${when} · ${esc(detail)}` : when;
  const waHref = waLink(t.phone, txMessage(t.student, t));
  return `<div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.2rem .75rem;align-items:center;padding:.7rem 1.25rem;border-top:1px solid var(--line);color:inherit">
    <a title="${esc(t.studentName || "Student")} · ${when}" href="#/student/${encodeURIComponent(t.studentId)}" style="min-width:0;color:inherit;text-decoration:none">
      <div style="display:flex;align-items:center;gap:.45rem;min-width:0">
        <span class="badge ${dep ? "badge-pos" : "badge-neg"}" style="flex:none">${dep ? "Deposit" : "Withdrawal"}</span>
        <span style="min-width:0;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.studentName || "Student")}</span>
      </div>
      <div class="text-muted" style="font-size:.78rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${meta}</div>
    </a>
    <div style="display:flex;align-items:center;gap:.5rem;text-align:right;white-space:nowrap">
      <div>
        <div class="money ${dep ? "text-pos" : "text-neg"}" style="font-weight:600">${dep ? "+" : "−"}${formatINR(t.amount)}</div>
        <div class="text-muted money" style="font-size:.75rem">${formatINR(t.balanceAfter)}</div>
      </div>
      <a class="icon-btn" style="width:1.7rem;height:1.7rem" href="${esc(waHref)}" target="_blank" rel="noopener noreferrer" aria-label="Send this receipt on WhatsApp" title="Send this receipt on WhatsApp">${icon("chat", "w-4 h-4")}</a>
    </div>
  </div>`;
}

// ---- Cash flow: every rupee in and out, with running balance -----------------------
function flowRowsHtml(entries) {
  let bal = 0;
  const rows = [`<div class="cf-row cf-open">
    <span class="cf-when"><span class="cf-date">Start</span></span>
    <span class="cf-who">Opening balance</span>
    <span class="cf-amt money">—</span>
    <span class="cf-bal money">₹0</span>
  </div>`];
  entries.forEach((t) => {
    const dep = t.type === "deposit";
    bal += dep ? t.amount : -t.amount;
    rows.push(`<div class="cf-row">
      <span class="cf-when"><span class="cf-date">${esc(fmtDate(t.date))}</span><span class="cf-time">${esc(fmtTime(t.time))}</span></span>
      <span class="cf-who">${esc(t.name)}</span>
      <span class="cf-amt money ${dep ? "cf-in" : "cf-out"}">${dep ? "+" : "−"}${formatINR(t.amount)}</span>
      <span class="cf-bal money"${bal < 0 ? ' style="color:var(--neg)"' : ""}>${formatINR(bal)}</span>
    </div>`);
  });
  return rows.join("");
}

function clockNow() {
  return new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

async function loadFlow() {
  const [statsRes, txRes, namesRes] = await Promise.all([
    fetchStats(),
    supabase
      .from("transactions")
      .select("id,student_id,type,amount,tx_date,tx_time,created_at")
      .eq("institution_id", state.institution.id)
      .order("tx_date", { ascending: true })
      .order("tx_time", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(FLOW_LIMIT),
    fetchStudentMap(),
  ]);
  if (txRes.error) throw fail(txRes.error);
  return { stats: statsRes, txs: txRes.data || [], names: namesRes };
}

async function paintFlow(root) {
  const body = root.querySelector("#ie-body");
  if (!body) return;
  const incEl = body.querySelector("#ie-inc");
  const expEl = body.querySelector("#ie-exp");
  const netEl = body.querySelector("#ie-net");
  const rowsEl = body.querySelector("#ie-rows");
  const stampEl = root.querySelector("#ie-updated");
  const stamp = (t) => { if (stampEl) stampEl.textContent = t; };
  try {
    const { stats, txs, names } = await loadFlow();
    if (!aliveFlag || !document.body.contains(body)) return;

    const income = stats.totalDeposits || 0;
    const expense = stats.totalWithdrawals || 0;
    const net = income - expense;
    incEl.textContent = formatINR(income);
    expEl.textContent = formatINR(expense);
    netEl.textContent = formatINR(net);
    netEl.style.color = net < 0 ? "var(--neg)" : "";

    const entries = txs.map((t) => ({
      type: t.type === "deposit" ? "deposit" : "withdraw",
      amount: Number(t.amount) || 0,
      date: String(t.tx_date || "").slice(0, 10),
      time: String(t.tx_time || "").slice(0, 5),
      name: names.get(t.student_id)?.name || "Student",
    }));

    rowsEl.innerHTML = entries.length
      ? flowRowsHtml(entries)
      : `<p class="text-muted" style="padding:1rem 1.25rem;font-size:.85rem">No entries yet. The first deposit or withdrawal will show here.</p>`;
    rowsEl.setAttribute("aria-busy", "false");
    rowsEl.scrollTop = rowsEl.scrollHeight;
    stamp("Live · updated " + clockNow());
  } catch (e) {
    if (!aliveFlag) return;
    stamp("Live · totals could not load: " + friendlyError(e));
  }
}

function sectionError(e) {
  return `<p class="text-muted" style="padding:1rem 1.25rem;font-size:.85rem">${esc(friendlyError(e))}</p>`;
}

async function loadLists(root, ctx) {
  const lb = root.querySelector("#lb-list");
  const rt = root.querySelector("#rt-list");
  if (!lb || !rt) return;

  const [lbRes, rtRes, namesRes] = await Promise.allSettled([
    loadLeaderboard(),
    loadRecent(),
    fetchStudentMap(),
  ]);
  if (!ctx.alive() || !aliveFlag) return;
  const students = namesRes.status === "fulfilled" ? namesRes.value : new Map();

  if (lbRes.status === "fulfilled") {
    const top = lbRes.value;
    lb.innerHTML = top.length
      ? `<div class="lb-head" aria-hidden="true"><span>#</span><span>Student</span><span>Balance</span></div>` +
        `<div class="lb-scroll" tabindex="0" aria-label="Full balance ranking, scroll for more">${top.map(lbRow).join("")}</div>`
      : emptyState({
          iconName: "users",
          title: "No students yet",
          text: "Add a student to see the balance leaderboard.",
          actionHtml: `<a class="btn btn-primary" href="#/students?add=1">${icon("plus", "w-4 h-4")} Add student</a>`,
        });
  } else {
    lb.innerHTML = sectionError(lbRes.reason);
  }

  if (rtRes.status !== "fulfilled") {
    rt.innerHTML = sectionError(rtRes.reason);
    return;
  }
  const recent = rtRes.value;
  if (!recent.length) {
    rt.innerHTML = emptyState({
      iconName: "inbox",
      title: "No transactions yet",
      text: "Deposits and withdrawals from every student show up here.",
    });
    return;
  }
  recent.forEach((t) => {
    const s = students.get(t.studentId);
    const name = s?.name || "Student";
    t.studentName = name;
    t.student = { name, grade: s?.grade || "" };
    t.phone = s?.phone || "";
  });
  rt.innerHTML = `<div class="rt-scroll" tabindex="0" aria-label="All recent transactions, scroll for more">${recent.map(rtRow).join("")}</div>`;
}

export async function render(root, ctx) {
  const first = state.user?.name && !state.user.name.includes("@") ? state.user.name.split(" ")[0] : "";
  root.innerHTML = header(first) + `<div class="skel" style="height:6rem"></div>`;

  let s;
  try {
    s = await fetchStats();
  } catch (e) {
    if (!ctx.alive()) return;
    root.innerHTML = header("") + errorState(friendlyError(e));
    root.querySelector("[data-retry]")?.addEventListener("click", ctx.reload);
    return;
  }
  if (!ctx.alive()) return;

  aliveFlag = true;
  const num = (k) => Number(s[k]) || 0;
  const updated = s.updatedAt ? new Date(s.updatedAt) : null;
  const hasDeposits = num("totalDeposits") > 0;

  root.innerHTML = `
    ${header(first)}
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="card card-pad hero-card sm:col-span-2 lg:col-span-1 card-hover" data-reveal>
        <div class="flex items-center justify-between"><span class="stat-label">Net balance held</span></div>
        <div class="stat-value money" id="st-net" style="font-size:2.1rem">–</div>
        <div style="font-size:.78rem;opacity:.8;margin-top:.5rem">Deposits minus withdrawals</div>
      </div>
      ${statCard({ label: "Total deposits", id: "st-dep", iconName: "down", tone: "pos" })}
      ${statCard({ label: "Total withdrawals", id: "st-wd", iconName: "up", tone: "neg" })}
      ${statCard({
        label: "Active students", id: "st-stu", iconName: "users", tone: "accent",
        extra: `<div class="text-muted" id="st-stu-extra" style="font-size:.78rem;margin-top:.5rem">${formatNumber(num("archivedStudents"))} archived · ${formatNumber(num("txCount"))} transactions</div>`,
      })}
    </div>

    <div class="card card-pad" style="margin-top:1rem" data-reveal>
      <div class="flex items-center justify-between flex-wrap gap-3" style="margin-bottom:1rem">
        <div>
          <h2 class="font-display" style="font-size:1.2rem;font-weight:600">Deposits over time</h2>
          <p class="text-muted" style="font-size:.8rem">${updated ? "Summary last updated " + esc(updated.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })) : "Updated with every transaction"}</p>
        </div>
        <div class="tabs" role="tablist" aria-label="Chart range">
          <button class="tab" role="tab" data-mode="daily" aria-selected="true">30 days</button>
          <button class="tab" role="tab" data-mode="monthly" aria-selected="false">12 months</button>
        </div>
      </div>
      ${hasDeposits
        ? `<div style="position:relative;height:280px"><canvas id="dep-chart" aria-label="Deposits over time"></canvas></div>`
        : emptyState({ iconName: "down", title: "No deposits yet", text: "Once you record deposits, the trend shows up here." })}
    </div>

    <section class="card" id="ie-card" style="margin-top:1rem" data-reveal aria-labelledby="ie-title">
      <div class="flex items-start justify-between gap-3 flex-wrap" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
        <div>
          <h2 id="ie-title" class="font-display" style="font-size:1.15rem;font-weight:600">Income, expense and balance</h2>
          <p class="text-muted" style="font-size:.78rem">Every rupee in and out of the system, in date order</p>
          <p class="text-muted" style="font-size:.78rem"><span class="live-dot" aria-hidden="true"></span> <span id="ie-updated">Loading…</span></p>
        </div>
        <a class="btn btn-ghost btn-sm" href="#/reports">Full report</a>
      </div>
      <div id="ie-body">
        <div class="ie-sum">
          <div class="ie-tile"><span class="stat-label">Total income</span><div class="ie-figure money text-pos" id="ie-inc">–</div><span class="ie-note">All deposits added</span></div>
          <div class="ie-tile"><span class="stat-label">Total expenses</span><div class="ie-figure money text-neg" id="ie-exp">–</div><span class="ie-note">All withdrawals deducted</span></div>
          <div class="ie-tile"><span class="stat-label">Current balance</span><div class="ie-figure money" id="ie-net">–</div><span class="ie-note">Money in the system now</span></div>
        </div>
        <div class="cf-head" aria-hidden="true"><span>Date &amp; time</span><span>Student</span><span>Added / deducted</span><span>Balance after</span></div>
        <div id="ie-rows" class="cf-scroll" aria-busy="true" tabindex="0" aria-label="All transactions with running balance"><div style="padding:1rem 1.25rem"><div class="skel" style="height:2rem;margin-bottom:.45rem"></div><div class="skel" style="height:2rem;margin-bottom:.45rem"></div><div class="skel" style="height:2rem"></div></div></div>
        <p class="ie-foot">The balance starts at ₹0. Each deposit adds to it and each withdrawal deducts from it. This panel refreshes every 20 seconds while the page is open.</p>
      </div>
    </section>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4" style="margin-top:1rem">
      <section class="card" data-reveal aria-labelledby="lb-title">
        <div class="flex items-start justify-between gap-3 flex-wrap" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
          <div>
            <h2 id="lb-title" class="font-display" style="font-size:1.15rem;font-weight:600">Balance leaderboard</h2>
            <p class="text-muted" style="font-size:.78rem">All active students ranked by balance held. Scroll the list to see the full ranking.</p>
          </div>
          <a class="btn btn-ghost btn-sm" href="#/students">All students</a>
        </div>
        <div id="lb-list" aria-live="polite">${`<div style="padding:1rem 1.25rem"><div class="skel" style="height:2.6rem;margin-bottom:.5rem"></div><div class="skel" style="height:2.6rem;margin-bottom:.5rem"></div><div class="skel" style="height:2.6rem"></div></div>`}</div>
      </section>

      <section class="card" data-reveal aria-labelledby="rt-title">
        <div class="flex items-start justify-between gap-3 flex-wrap" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
          <div>
            <h2 id="rt-title" class="font-display" style="font-size:1.15rem;font-weight:600">Recent transactions</h2>
            <p class="text-muted" style="font-size:.78rem">Latest deposits and withdrawals, all students.</p>
          </div>
          <a class="btn btn-ghost btn-sm" href="#/reports">Reports</a>
        </div>
        <div id="rt-list" aria-live="polite">${`<div style="padding:1rem 1.25rem"><div class="skel" style="height:2.6rem;margin-bottom:.5rem"></div><div class="skel" style="height:2.6rem;margin-bottom:.5rem"></div><div class="skel" style="height:2.6rem"></div></div>`}</div>
      </section>
    </div>`;
  staggerIn(root);

  countUp(root.querySelector("#st-net"), num("netBalance"));
  countUp(root.querySelector("#st-dep"), num("totalDeposits"));
  countUp(root.querySelector("#st-wd"), num("totalWithdrawals"));
  countUp(root.querySelector("#st-stu"), num("totalStudents"), { format: formatNumber });

  void loadLists(root, ctx);
  void paintFlow(root);

  let chartMap = s.depositsByDay || {};
  let chartMode = "daily";
  const canvas = root.querySelector("#dep-chart");
  if (canvas) {
    drawChart(canvas, chartMap, chartMode);
    root.querySelectorAll("[data-mode]").forEach((b) =>
      b.addEventListener("click", () => {
        chartMode = b.dataset.mode;
        root.querySelectorAll("[data-mode]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
        drawChart(canvas, chartMap, chartMode);
      })
    );
    themeListener = () => drawChart(canvas, chartMap, chartMode);
    document.addEventListener("themechange", themeListener);
  }

  // Refresh summary cards, chart and cash flow every 20 seconds while the tab is visible.
  const refresh = async () => {
    if (!aliveFlag || !ctx.alive() || document.hidden) return;
    try {
      const next = await fetchStats();
      if (!aliveFlag) return;
      const set = (sel, text) => { const el = root.querySelector(sel); if (el) el.textContent = text; };
      set("#st-net", formatINR(next.netBalance));
      set("#st-dep", formatINR(next.totalDeposits));
      set("#st-wd", formatINR(next.totalWithdrawals));
      set("#st-stu", formatNumber(next.totalStudents));
      set("#st-stu-extra", `${formatNumber(next.archivedStudents)} archived · ${formatNumber(next.txCount)} transactions`);
      const nextMap = next.depositsByDay || {};
      if (canvas && JSON.stringify(nextMap) !== JSON.stringify(chartMap)) {
        chartMap = nextMap;
        drawChart(canvas, chartMap, chartMode);
      }
      const updatedAt = next.updatedAt ? new Date(next.updatedAt) : null;
      const stampEl = root.querySelector("#ie-updated");
      if (stampEl && updatedAt && String(next.updatedAt) !== String(s.updatedAt)) {
        s = next;
        void loadLists(root, ctx);
        void paintFlow(root);
      }
    } catch (_) { /* keep the last good values */ }
  };
  timers.push(setInterval(refresh, REFRESH_MS));
  timers.push(setInterval(() => { if (aliveFlag && ctx.alive() && !document.hidden) void paintFlow(root); }, REFRESH_MS * 2));
}
