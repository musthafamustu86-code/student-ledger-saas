// Dashboard: ONE document read (meta/summary) for the totals and chart, plus two
// small lists: the balance leaderboard (top students by balance) and the latest
// transactions across every student.
import {
  db, doc, getDoc, getDocs, collection, collectionGroup, query, where, orderBy, limit, startAfter, onSnapshot,
} from "./firebase.js";
import { esc, formatINR, formatNumber, MONTHS, todayStr, fmtDate, fmtTime, waLink } from "./utils.js";
import { icon, skeletonCards, countUp, staggerIn, friendlyError, errorState, emptyState } from "./ui.js";
import { txMessage } from "./ledger.js";
import { state } from "./state.js";

let chart = null;
let themeListener = null;
let ieUnsubs = [];

const LB_PAGE = 500;     // students read per page while loading the full ranking
const RT_PAGE = 500;     // transactions read per page while loading the full list

export function cleanup() {
  chart?.destroy();
  chart = null;
  if (themeListener) document.removeEventListener("themechange", themeListener);
  themeListener = null;
  ieUnsubs.forEach((u) => { try { u(); } catch { /* already closed */ } });
  ieUnsubs = [];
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

// ---- Balance leaderboard + recent transactions ------------------------------------
const ROW = "display:grid;align-items:center;gap:.15rem .7rem;padding:.72rem 1.25rem;border-top:1px solid var(--line);color:inherit;text-decoration:none";

/** Every transaction across all students, newest date first. Reads in pages of 500. */
async function loadRecent(ctx) {
  const all = [];
  let cursor = null;
  for (;;) {
    const cons = [orderBy("date", "desc"), limit(RT_PAGE)];
    if (cursor) cons.push(startAfter(cursor));
    const snap = await getDocs(query(collectionGroup(db, "transactions"), ...cons));
    if (!ctx.alive()) return null;
    snap.docs.forEach((d) => all.push({
      id: d.id,
      studentId: d.ref.parent.parent?.id || "",
      ...d.data(),
    }));
    if (snap.docs.length < RT_PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return all;
}

/** Each active student, highest balance first. Reads in pages of 500. */
async function loadLeaderboard(ctx) {
  const all = [];
  let cursor = null;
  for (;;) {
    const cons = [orderBy("balance", "desc"), limit(LB_PAGE)];
    if (cursor) cons.push(startAfter(cursor));
    const snap = await getDocs(query(collection(db, "students"), ...cons));
    if (!ctx.alive()) return null;
    snap.docs.forEach((d) => {
      const s = { id: d.id, ...d.data() };
      if (!s.archived) all.push(s);
    });
    if (snap.docs.length < LB_PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return all;
}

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

// ---- Live system cash flow: every rupee in and out, with running balance ---------
const FLOW_LIMIT = 3000; // latest entries loaded for the running balance

function flowMs(t) {
  const c = t.createdAt;
  if (c && typeof c.toMillis === "function") return c.toMillis();
  if (c && typeof c.seconds === "number") return c.seconds * 1000;
  return 0;
}

/** Oldest first: by date, then time, then the exact save moment. */
function flowOrder(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.time !== b.time) return String(a.time || "").localeCompare(String(b.time || ""));
  return flowMs(a) - flowMs(b);
}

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

/**
 * Live cash flow: one listener on meta/summary for the all-time totals, one on every
 * transaction in date order for the running balance, and one on students for names.
 * All three update without a reload.
 */
function subscribeFlow(root, ctx) {
  const body = root.querySelector("#ie-body");
  if (!body) return;
  const incEl = body.querySelector("#ie-inc");
  const expEl = body.querySelector("#ie-exp");
  const netEl = body.querySelector("#ie-net");
  const rowsEl = body.querySelector("#ie-rows");
  const stampEl = root.querySelector("#ie-updated");
  const stamp = (t) => { if (stampEl) stampEl.textContent = t; };

  ieUnsubs.forEach((u) => { try { u(); } catch { /* already closed */ } });
  ieUnsubs = [];

  const totals = { income: 0, expense: 0 };
  const paintTotals = () => {
    const net = totals.income - totals.expense;
    incEl.textContent = formatINR(totals.income);
    expEl.textContent = formatINR(totals.expense);
    netEl.textContent = formatINR(net);
    netEl.style.color = net < 0 ? "var(--neg)" : "";
  };

  ieUnsubs.push(onSnapshot(doc(db, "meta", "summary"), (snap) => {
    if (!ctx.alive()) return;
    const s = snap.exists() ? snap.data() : {};
    totals.income = Number(s.totalDeposits) || 0;
    totals.expense = Number(s.totalWithdrawals) || 0;
    paintTotals();
    stamp("Live · updated " + clockNow());
  }, (e) => {
    if (!ctx.alive()) return;
    stamp("Live · totals could not load: " + friendlyError(e));
  }));

  const names = new Map();
  let txs = [];
  let ready = false;
  let pinned = true; // follow the newest entry while the reader is at the bottom

  const paintRows = () => {
    if (!ready) return;
    rowsEl.innerHTML = txs.length
      ? flowRowsHtml(txs)
      : `<p class="text-muted" style="padding:1rem 1.25rem;font-size:.85rem">No entries yet. The first deposit or withdrawal will show here.</p>`;
    rowsEl.setAttribute("aria-busy", "false");
    if (pinned) rowsEl.scrollTop = rowsEl.scrollHeight;
    stamp("Live · updated " + clockNow());
  };

  // Scroll to the newest entry on first paint, and stay there for live updates
  // unless the reader has scrolled up to older entries.
  rowsEl.addEventListener("scroll", () => {
    pinned = rowsEl.scrollHeight - rowsEl.scrollTop - rowsEl.clientHeight < 40;
  }, { passive: true });

  ieUnsubs.push(onSnapshot(collection(db, "students"), (snap) => {
    if (!ctx.alive()) return;
    names.clear();
    snap.forEach((d) => names.set(d.id, d.data().name || "Student"));
    txs.forEach((t) => { t.name = t.docName || names.get(t.studentId) || "Student"; });
    paintRows();
  }, (e) => console.warn("Dashboard: student names for cash flow could not load.", e)));

  ieUnsubs.push(onSnapshot(
    query(collectionGroup(db, "transactions"), orderBy("date", "asc"), limit(FLOW_LIMIT)),
    (snap) => {
      if (!ctx.alive()) return;
      txs = snap.docs.map((d) => {
        const t = d.data();
        const sid = d.ref.parent.parent?.id || "";
        const docName = t.studentName || "";
        return {
          id: d.id, studentId: sid, docName,
          name: docName || names.get(sid) || "Student",
          type: t.type, amount: Number(t.amount) || 0,
          date: String(t.date || ""), time: String(t.time || ""), createdAt: t.createdAt,
        };
      }).sort(flowOrder);
      ready = true;
      paintRows();
    },
    (e) => {
      if (!ctx.alive()) return;
      console.warn("Dashboard: cash flow list could not load.", e);
      rowsEl.innerHTML = `<p class="text-muted" style="padding:.9rem 1.25rem;font-size:.8rem">The entry list is not available right now. The totals above are still live.</p>`;
      rowsEl.setAttribute("aria-busy", "false");
    }
  ));
}

function sectionError(e) {
  return `<p class="text-muted" style="padding:1rem 1.25rem;font-size:.85rem">${esc(friendlyError(e))}</p>`;
}

function stamp(t) {
  const c = t.createdAt;
  if (!c) return 0;
  if (typeof c.toMillis === "function") return c.toMillis();
  return (Number(c.seconds) || 0) * 1000;
}

function newestFirst(a, b) {
  return a.date === b.date ? stamp(b) - stamp(a) : (a.date < b.date ? 1 : -1);
}

/**
 * Used when the collection-group query is not indexed yet: read the last two
 * entries of every active student, then merge. Only single-field indexes are
 * needed, so it always works.
 */
async function recentFromStudents() {
  const snap = await getDocs(query(collection(db, "students"), where("archived", "==", false)));
  const students = snap.docs.map((d) => ({ id: d.id, name: d.data().name, archived: d.data().archived }));
  const out = [];
  for (let i = 0; i < students.length; i += 10) {
    const part = await Promise.all(students.slice(i, i + 10).map((s) =>
      getDocs(query(collection(db, "students", s.id, "transactions"), orderBy("createdAt", "desc"), limit(2)))
        .then((snap2) => snap2.docs.map((d) => ({ id: d.id, studentId: s.id, studentName: s.name, ...d.data() })))
        .catch(() => [])
    ));
    out.push(...part.flat());
  }
  return out;
}

async function loadLists(root, ctx) {
  const lb = root.querySelector("#lb-list");
  const rt = root.querySelector("#rt-list");
  if (!lb || !rt) return;

  const students = new Map();
  const [lbRes, rtRes] = await Promise.allSettled([
    loadLeaderboard(ctx),
    loadRecent(ctx),
  ]);
  if (!ctx.alive()) return;

  if (lbRes.status === "fulfilled" && lbRes.value) {
    const top = lbRes.value;
    top.forEach((s) => students.set(s.id, { name: s.name || "Student", grade: s.grade || "", phone: s.phone || "" }));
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

  let recent = [];
  if (rtRes.status === "fulfilled" && rtRes.value) {
    recent = rtRes.value;
  } else {
    console.warn("Dashboard: recent transactions fell back to per-student reads.", rtRes.reason);
    try {
      recent = await recentFromStudents();
    } catch (e) {
      if (!ctx.alive()) return;
      rt.innerHTML = sectionError(e);
      return;
    }
    if (!ctx.alive()) return;
  }

  recent.sort(newestFirst);

  if (!recent.length) {
    rt.innerHTML = emptyState({
      iconName: "inbox",
      title: "No transactions yet",
      text: "Deposits and withdrawals from every student show up here.",
    });
    return;
  }

  const missing = [...new Set(recent.map((t) => t.studentId))]
    .filter((id) => id && !students.has(id));
  if (missing.length) {
    const snaps = await Promise.all(
      missing.map((id) => getDoc(doc(db, "students", id)).catch(() => null))
    );
    if (!ctx.alive()) return;
    snaps.forEach((snap, i) => {
      if (snap?.exists()) {
        const d = snap.data();
        students.set(missing[i], { name: d.name || "Student", grade: d.grade || "", phone: d.phone || "" });
      }
    });
  }
  recent.forEach((t) => {
    const s = students.get(t.studentId);
    const name = t.studentName || s?.name || "Student";
    t.studentName = name;
    t.student = { name, grade: s?.grade || "" };
    t.phone = s?.phone || "";
  });
  rt.innerHTML = `<div class="rt-scroll" tabindex="0" aria-label="All recent transactions, scroll for more">${recent.map(rtRow).join("")}</div>`;
}

export async function render(root, ctx) {
  root.innerHTML = header(state.user?.name?.split(" ")[0] && !state.user.name.includes("@") ? state.user.name.split(" ")[0] : "") + skeletonCards(4);

  let s;
  try {
    const snap = await getDoc(doc(db, "meta", "summary")); // the ONLY summary read on this page
    s = snap.exists() ? snap.data() : {};
  } catch (e) {
    if (!ctx.alive()) return;
    root.innerHTML = header("") + errorState(friendlyError(e));
    root.querySelector("[data-retry]")?.addEventListener("click", ctx.reload);
    return;
  }
  if (!ctx.alive()) return;

  const num = (k) => Number(s[k]) || 0;
  const updated = s.updatedAt?.toDate ? s.updatedAt.toDate() : null;
  const hasDeposits = num("totalDeposits") > 0;

  root.innerHTML = `
    ${header(state.user?.name && !state.user.name.includes("@") ? state.user.name.split(" ")[0] : "")}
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
          <p class="text-muted" style="font-size:.78rem"><span class="live-dot" aria-hidden="true"></span> <span id="ie-updated">Connecting…</span></p>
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
        <p class="ie-foot">The balance starts at ₹0. Each deposit adds to it and each withdrawal deducts from it. The list shows the latest entries first at the bottom and updates live.</p>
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
            <p class="text-muted" style="font-size:.78rem">Latest deposits and withdrawals, all students. Scroll the list to see all entries.</p>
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
  subscribeFlow(root, ctx);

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

  // Keep the four summary cards and the chart live, so a deposit or withdrawal
  // recorded anywhere shows up here without a reload.
  ieUnsubs.push(onSnapshot(doc(db, "meta", "summary"), (snap) => {
    if (!ctx.alive()) return;
    const d = snap.exists() ? snap.data() : {};
    const n = (k) => Number(d[k]) || 0;
    const set = (sel, text) => { const el = root.querySelector(sel); if (el) el.textContent = text; };
    set("#st-net", formatINR(n("netBalance")));
    set("#st-dep", formatINR(n("totalDeposits")));
    set("#st-wd", formatINR(n("totalWithdrawals")));
    set("#st-stu", formatNumber(n("totalStudents")));
    set("#st-stu-extra", `${formatNumber(n("archivedStudents"))} archived · ${formatNumber(n("txCount"))} transactions`);
    const nextMap = d.depositsByDay || {};
    if (canvas && JSON.stringify(nextMap) !== JSON.stringify(chartMap)) {
      chartMap = nextMap;
      drawChart(canvas, chartMap, chartMode);
    }
  }, (e) => console.warn("Dashboard: summary live updates stopped.", e)));
}
