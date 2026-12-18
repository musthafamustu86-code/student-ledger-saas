// Reports: whole-school (with date range) and individual ledger.
// Exports: PDF (html2pdf), print-friendly layout, CSV.
// Reads are kept low: with no date range the whole report uses each student's stored
// totals (1 read per student). With a range it also reads only the transactions in it.
import {
  db, collection, collectionGroup, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter,
} from "./firebase.js";
import { APP } from "./config.js";
import {
  esc, formatINR, formatNumber, formatPhone, fmtDate, fmtTime, todayStr, toCSV, downloadFile, slug,
} from "./utils.js";
import { icon, toast, setBusy, friendlyError, errorState, emptyState } from "./ui.js";

const PAGE = 500;
let R = null;

export function cleanup() {
  R = null;
}

// ---- Data loading -------------------------------------------------------------------
async function loadAll(baseQueryFn) {
  const out = [];
  let cursor = null;
  for (;;) {
    const snap = await getDocs(baseQueryFn(cursor));
    out.push(...snap.docs);
    if (snap.docs.length < PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return out;
}

async function loadStudents() {
  if (R.students) return R.students;
  const docs = await loadAll((cur) =>
    query(collection(db, "students"), orderBy("nameLower"), ...(cur ? [startAfter(cur)] : []), limit(PAGE))
  );
  R.students = docs.map((d) => ({ id: d.id, ...d.data() }));
  return R.students;
}

async function loadWholeReport(from, to, includeArchived) {
  const students = (await loadStudents()).filter((s) => includeArchived || !s.archived);
  let rows;
  if (!from && !to) {
    rows = students.map((s) => ({
      s, dep: s.totalDeposits || 0, wd: s.totalWithdrawals || 0, bal: s.balance || 0, n: null,
    }));
  } else {
    const cons = [];
    if (from) cons.push(where("date", ">=", from));
    if (to) cons.push(where("date", "<=", to));
    const docs = await loadAll((cur) =>
      query(collectionGroup(db, "transactions"), ...cons, orderBy("date"), ...(cur ? [startAfter(cur)] : []), limit(PAGE))
    );
    const agg = new Map();
    for (const d of docs) {
      const sid = d.ref.parent.parent.id;
      const t = d.data();
      const a = agg.get(sid) || { dep: 0, wd: 0, n: 0 };
      if (t.type === "deposit") a.dep += t.amount;
      else a.wd += t.amount;
      a.n++;
      agg.set(sid, a);
    }
    rows = students.map((s) => {
      const a = agg.get(s.id) || { dep: 0, wd: 0, n: 0 };
      return { s, dep: a.dep, wd: a.wd, bal: s.balance || 0, n: a.n };
    });
    R.txRead = docs.length;
  }
  return rows;
}

async function loadLedger(studentId, from, to) {
  const sSnap = await getDoc(doc(db, "students", studentId));
  if (!sSnap.exists()) throw new Error("Student not found.");
  const cons = [];
  if (from) cons.push(where("date", ">=", from));
  if (to) cons.push(where("date", "<=", to));
  const docs = await loadAll((cur) =>
    query(collection(db, "students", studentId, "transactions"), ...cons, orderBy("date"), orderBy("createdAt"), ...(cur ? [startAfter(cur)] : []), limit(PAGE))
  );
  return { student: { id: sSnap.id, ...sSnap.data() }, txs: docs.map((d) => ({ id: d.id, ...d.data() })) };
}

// ---- Cash flow: every rupee in and out of the system, with running balance ----------
function txMs(t) {
  const c = t.createdAt;
  if (c && typeof c.toMillis === "function") return c.toMillis();
  if (c && typeof c.seconds === "number") return c.seconds * 1000;
  return 0;
}

/** Oldest first: by date, then time, then the exact save moment. */
function flowSort(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.time !== b.time) return String(a.time || "").localeCompare(String(b.time || ""));
  return txMs(a) - txMs(b);
}

async function loadCashFlow(from, to) {
  const students = await loadStudents();
  const names = new Map(students.map((s) => [s.id, s.name || "Student"]));
  const cons = to ? [where("date", "<=", to)] : [];
  const docs = await loadAll((cur) =>
    query(collectionGroup(db, "transactions"), ...cons, orderBy("date"), ...(cur ? [startAfter(cur)] : []), limit(PAGE))
  );
  const all = docs.map((d) => {
    const t = d.data();
    const sid = d.ref.parent.parent?.id || "";
    return {
      studentId: sid,
      name: names.get(sid) || t.studentName || "Student",
      type: t.type === "deposit" ? "deposit" : "withdraw",
      amount: Number(t.amount) || 0,
      date: String(t.date || ""),
      time: String(t.time || ""),
      createdAt: t.createdAt,
    };
  }).sort(flowSort);

  // Entries before the start date build the opening balance, so the running
  // balance always matches the real money in the system.
  let opening = 0;
  const rows = [];
  for (const t of all) {
    if (from && t.date < from) {
      opening += t.type === "deposit" ? t.amount : -t.amount;
    } else {
      rows.push(t);
    }
  }
  let bal = opening;
  let dep = 0;
  let wd = 0;
  const out = rows.map((t) => {
    const d = t.type === "deposit";
    if (d) { bal += t.amount; dep += t.amount; }
    else { bal -= t.amount; wd += t.amount; }
    return { ...t, balance: bal };
  });
  R.txRead = docs.length;
  return { opening, rows: out, dep, wd, closing: bal };
}

// ---- Sheet builders (white "paper" markup used for screen, PDF and print) ----------------
function periodText(from, to) {
  if (from && to) return `${fmtDate(from)} to ${fmtDate(to)}`;
  if (from) return `From ${fmtDate(from)}`;
  if (to) return `Up to ${fmtDate(to)}`;
  return "All time";
}

function sheetHead(title, sub) {
  return `<div class="sheet-head">
    <div><h2>${esc(APP.schoolName)}</h2><div class="sub">${esc(title)}</div></div>
    <div class="sub" style="text-align:right">${sub}<br>Generated ${esc(fmtDate(todayStr()))}</div>
  </div>`;
}

function wholeSheet(rows, from, to, includeArchived) {
  const dep = rows.reduce((a, r) => a + r.dep, 0);
  const wd = rows.reduce((a, r) => a + r.wd, 0);
  const bal = rows.reduce((a, r) => a + r.bal, 0);
  const ranged = !!(from || to);
  return `<div class="sheet" id="sheet">
    ${sheetHead("Student ledger summary", `Period: <b>${esc(periodText(from, to))}</b>`)}
    <div class="kv">
      <div><small>Students</small><b>${formatNumber(rows.length)}</b></div>
      <div><small>${ranged ? "Deposits in period" : "Total deposits"}</small><b class="dep">${formatINR(dep)}</b></div>
      <div><small>${ranged ? "Withdrawals in period" : "Total withdrawals"}</small><b class="wd">${formatINR(wd)}</b></div>
      <div><small>Combined balance now</small><b>${formatINR(bal)}</b></div>
    </div>
    <table>
      <thead><tr><th>#</th><th>Student</th><th>Class</th><th class="num">Deposits</th><th class="num">Withdrawals</th><th class="num">Balance</th></tr></thead>
      <tbody>
        ${rows.map((r, i) => `<tr>
          <td>${i + 1}</td>
          <td>${esc(r.s.name)}${r.s.archived ? ' <span class="sub">(archived)</span>' : ""}</td>
          <td>${esc(r.s.grade || "")}</td>
          <td class="num dep">${formatINR(r.dep)}</td>
          <td class="num wd">${formatINR(r.wd)}</td>
          <td class="num"><b>${formatINR(r.bal)}</b></td>
        </tr>`).join("")}
      </tbody>
      <tfoot><tr><td></td><td>Total</td><td></td><td class="num">${formatINR(dep)}</td><td class="num">${formatINR(wd)}</td><td class="num">${formatINR(bal)}</td></tr></tfoot>
    </table>
    <div class="foot">${ranged ? "Deposits and withdrawals cover the selected period; balance is each student's current balance. " : ""}${includeArchived ? "Archived students are included." : "Archived students are excluded."}</div>
  </div>`;
}

function studentSheet(student, txs, from, to) {
  const dep = txs.filter((t) => t.type === "deposit").reduce((a, t) => a + t.amount, 0);
  const wd = txs.filter((t) => t.type === "withdraw").reduce((a, t) => a + t.amount, 0);
  return `<div class="sheet" id="sheet">
    ${sheetHead("Individual student ledger", `Period: <b>${esc(periodText(from, to))}</b>`)}
    <div style="margin-bottom:10px">
      <div style="font-size:16px;font-weight:700">${esc(student.name)}</div>
      <div class="sub">Class ${esc(student.grade || "—")} · Parent: ${esc(student.parentName || "—")} · ${esc(formatPhone(student.phone))}</div>
    </div>
    <div class="kv">
      <div><small>Deposits${from || to ? " in period" : ""}</small><b class="dep">${formatINR(dep)}</b></div>
      <div><small>Withdrawals${from || to ? " in period" : ""}</small><b class="wd">${formatINR(wd)}</b></div>
      <div><small>Current balance</small><b>${formatINR(student.balance)}</b></div>
      <div><small>Entries</small><b>${formatNumber(txs.length)}</b></div>
    </div>
    <table>
      <thead><tr><th>Date</th><th>Time</th><th>Type</th><th>Note / reason</th><th class="num">Amount</th><th class="num">Balance</th></tr></thead>
      <tbody>
        ${txs.length
          ? txs.map((t) => {
              const d = t.type === "deposit";
              return `<tr>
                <td>${esc(fmtDate(t.date))}</td><td>${esc(fmtTime(t.time))}</td>
                <td>${d ? "Deposit" : "Withdrawal"}</td>
                <td>${esc(d ? t.note || "" : t.reason || "")}</td>
                <td class="num ${d ? "dep" : "wd"}">${d ? "+" : "−"}${formatINR(t.amount)}</td>
                <td class="num">${formatINR(t.balanceAfter)}</td>
              </tr>`;
            }).join("")
          : `<tr><td colspan="6" style="text-align:center;padding:18px;color:#6b7280">No transactions in this period.</td></tr>`}
      </tbody>
    </table>
    <div class="foot">The balance column is the running balance after each entry. Entries are permanent records.</div>
  </div>`;
}

function cashFlowSheet(flow, from, to) {
  const ranged = !!(from || to);
  return `<div class="sheet" id="sheet">
    ${sheetHead("Cash flow — every rupee in and out", `Period: <b>${esc(periodText(from, to))}</b>`)}
    <div class="kv">
      <div><small>${ranged ? "Opening balance" : "Starting balance"}</small><b>${formatINR(flow.opening)}</b></div>
      <div><small>Money in</small><b class="dep">${formatINR(flow.dep)}</b></div>
      <div><small>Money out</small><b class="wd">${formatINR(flow.wd)}</b></div>
      <div><small>Closing balance</small><b>${formatINR(flow.closing)}</b></div>
      <div><small>Entries</small><b>${formatNumber(flow.rows.length)}</b></div>
    </div>
    <table>
      <thead><tr><th>Date</th><th>Time</th><th>Student</th><th class="num">Added</th><th class="num">Deducted</th><th class="num">Balance after</th></tr></thead>
      <tbody>
        <tr>
          <td></td><td></td>
          <td>Opening balance${from ? ` (before ${esc(fmtDate(from))})` : " (start)"}</td>
          <td class="num">—</td><td class="num">—</td>
          <td class="num"><b>${formatINR(flow.opening)}</b></td>
        </tr>
        ${flow.rows.length
          ? flow.rows.map((t) => {
              const d = t.type === "deposit";
              return `<tr>
                <td>${esc(fmtDate(t.date))}</td><td>${esc(fmtTime(t.time))}</td>
                <td>${esc(t.name)}</td>
                <td class="num dep">${d ? "+" + formatINR(t.amount) : ""}</td>
                <td class="num wd">${d ? "" : "−" + formatINR(t.amount)}</td>
                <td class="num">${formatINR(t.balance)}</td>
              </tr>`;
            }).join("")
          : `<tr><td colspan="6" style="text-align:center;padding:18px;color:#6b7280">No transactions in this period.</td></tr>`}
      </tbody>
      <tfoot><tr>
        <td></td><td></td><td>Total for the period</td>
        <td class="num">+${formatINR(flow.dep)}</td>
        <td class="num">−${formatINR(flow.wd)}</td>
        <td class="num">${formatINR(flow.closing)}</td>
      </tr></tfoot>
    </table>
    <div class="foot">The balance starts at ₹0 on the first entry in the system. Each deposit adds to it and each withdrawal deducts from it. Balance after is the running total in the system at that moment.</div>
  </div>`;
}

// ---- Exports ------------------------------------------------------------------------
function exportCSV() {
  const d = R.current;
  if (!d) return;
  let rows, name;
  if (d.kind === "flow") {
    rows = [["Date", "Time", "Student", "Type", "Amount", "Balance after"]];
    rows.push(["", "", "Opening balance" + (d.from ? " (before " + d.from + ")" : " (start)"), "", "", d.flow.opening]);
    d.flow.rows.forEach((t) => rows.push([t.date, t.time, t.name, t.type, t.type === "deposit" ? t.amount : -t.amount, t.balance]));
    name = `cash-flow-${d.from || "start"}-to-${d.to || todayStr()}.csv`;
  } else if (d.kind === "whole") {
    rows = [["Student", "Class", "Parent", "WhatsApp", "Deposits", "Withdrawals", "Balance", "Archived"]];
    d.rows.forEach((r) => rows.push([r.s.name, r.s.grade, r.s.parentName, r.s.phone, r.dep, r.wd, r.bal, r.s.archived ? "yes" : "no"]));
    name = `school-report-${todayStr()}.csv`;
  } else {
    rows = [["Date", "Time", "Type", "Amount", "Note/Reason", "Balance after", "Entered by"]];
    d.txs.forEach((t) => rows.push([t.date, t.time, t.type, t.amount, t.type === "deposit" ? t.note : t.reason, t.balanceAfter, t.createdByEmail || ""]));
    name = `ledger-${slug(d.student.name)}-${todayStr()}.csv`;
  }
  downloadFile(name, toCSV(rows));
}

async function exportPDF(btn) {
  const sheet = R.root.querySelector("#sheet");
  if (!sheet) return;
  if (typeof html2pdf === "undefined") return toast("The PDF library failed to load. Use Print → Save as PDF instead.", "error");
  const d = R.current;
  const name = d.kind === "flow"
    ? `cash-flow-${d.from || "start"}-to-${d.to || todayStr()}.pdf`
    : d.kind === "whole" ? `school-report-${todayStr()}.pdf` : `ledger-${slug(d.student.name)}-${todayStr()}.pdf`;
  setBusy(btn, true, "Preparing…");
  try {
    await html2pdf()
      .set({
        margin: [10, 8, 10, 8],
        filename: name,
        image: { type: "jpeg", quality: 0.96 },
        html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
        jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        pagebreak: { mode: ["css", "legacy"], avoid: ["tr"] },
      })
      .from(sheet)
      .save();
  } catch (e) {
    console.error(e);
    toast("Could not create the PDF: " + friendlyError(e), "error");
  } finally {
    setBusy(btn, false);
  }
}

// ---- Page ---------------------------------------------------------------------------
export async function render(root, ctx) {
  R = { root, ctx, students: null, current: null, mode: ctx.params.get("student") ? "student" : "whole" };
  const preStudent = ctx.params.get("student") || "";
  const monthStart = todayStr().slice(0, 8) + "01";

  root.innerHTML = `
    <div class="no-print">
      <h1 class="page-title" style="margin-bottom:1rem">Reports</h1>
      <div class="card card-pad" style="margin-bottom:1rem">
        <div class="flex flex-wrap items-end gap-3">
          <div class="tabs" role="tablist" aria-label="Report type">
            <button class="tab" role="tab" data-mode="whole" aria-selected="${R.mode === "whole"}">Whole school</button>
            <button class="tab" role="tab" data-mode="student" aria-selected="${R.mode === "student"}">Individual</button>
            <button class="tab" role="tab" data-mode="flow" aria-selected="${R.mode === "flow"}">Cash flow</button>
          </div>
        </div>
        <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" style="margin-top:1rem;align-items:end">
          <div id="student-pick" ${R.mode === "student" ? "" : "hidden"} class="sm:col-span-2 lg:col-span-1">
            <label class="label" for="r-student">Student</label>
            <select id="r-student" class="input"><option value="">Loading students…</option></select>
          </div>
          <div><label class="label" for="r-from">From date</label><input id="r-from" type="date" class="input" /></div>
          <div><label class="label" for="r-to">To date</label><input id="r-to" type="date" class="input" /></div>
          <div class="flex gap-2 flex-wrap">
            <button class="btn btn-primary" id="r-run">Generate</button>
            <button class="btn btn-ghost btn-sm" id="r-month" type="button">This month</button>
            <button class="btn btn-ghost btn-sm" id="r-clear" type="button">All time</button>
          </div>
        </div>
        <label id="arch-wrap" class="flex items-center gap-2" style="margin-top:.9rem;font-size:.86rem" ${R.mode === "whole" ? "" : "hidden"}>
          <input type="checkbox" id="r-arch" /> Include archived students
        </label>
      </div>
      <div id="r-actions" class="flex gap-2 flex-wrap" style="margin-bottom:1rem" hidden>
        <button class="btn btn-ghost" id="r-pdf">${icon("download", "w-4 h-4")} Download PDF</button>
        <button class="btn btn-ghost" id="r-print">${icon("printer", "w-4 h-4")} Print</button>
        <button class="btn btn-ghost" id="r-csv">${icon("download", "w-4 h-4")} Export CSV</button>
      </div>
    </div>
    <div id="r-out"><div class="card card-pad">${emptyState({ iconName: "report", title: "Choose a report", text: "Pick the report type and an optional date range, then press Generate." })}</div></div>`;

  const $ = (s) => root.querySelector(s);
  const out = $("#r-out");

  const setMode = (m) => {
    R.mode = m;
    root.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === m)));
    $("#student-pick").hidden = m !== "student";
    $("#arch-wrap").hidden = m !== "whole";
    $("#r-actions").hidden = true;
    R.current = null;
  };
  root.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

  $("#r-month").addEventListener("click", () => { $("#r-from").value = monthStart; $("#r-to").value = todayStr(); });
  $("#r-clear").addEventListener("click", () => { $("#r-from").value = ""; $("#r-to").value = ""; });

  $("#r-csv").addEventListener("click", exportCSV);
  $("#r-print").addEventListener("click", () => window.print());
  $("#r-pdf").addEventListener("click", (e) => exportPDF(e.currentTarget));

  // student dropdown
  const sel = $("#r-student");
  loadStudents()
    .then((list) => {
      if (!R || !ctx.alive()) return;
      sel.innerHTML =
        `<option value="">Select a student…</option>` +
        list.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}${s.grade ? " · " + esc(s.grade) : ""}${s.archived ? " (archived)" : ""}</option>`).join("");
      if (preStudent) {
        sel.value = preStudent;
        run();
      }
    })
    .catch((e) => {
      sel.innerHTML = `<option value="">Could not load students</option>`;
      toast(friendlyError(e), "error");
    });

  async function run() {
    const from = $("#r-from").value;
    const to = $("#r-to").value;
    if (from && to && from > to) return toast("The start date is after the end date.", "error");
    const btn = $("#r-run");
    setBusy(btn, true, "Working…");
    out.innerHTML = `<div class="card card-pad"><div class="skel" style="height:2rem;width:50%"></div><div class="skel" style="height:12rem;margin-top:1rem"></div></div>`;
    $("#r-actions").hidden = true;
    try {
      if (R.mode === "flow") {
        const flow = await loadCashFlow(from, to);
        if (!ctx.alive()) return;
        R.current = { kind: "flow", flow, from, to };
        out.innerHTML = `<div class="scroll-x">${cashFlowSheet(flow, from, to)}</div>`;
        $("#r-actions").hidden = false;
        if (from || to) toast(`Read ${formatNumber(R.txRead || 0)} transactions for this range.`, "info", 2500);
      } else if (R.mode === "whole") {
        const arch = $("#r-arch").checked;
        const rows = await loadWholeReport(from, to, arch);
        if (!ctx.alive()) return;
        R.current = { kind: "whole", rows };
        out.innerHTML = rows.length
          ? `<div class="scroll-x">${wholeSheet(rows, from, to, arch)}</div>`
          : `<div class="card card-pad">${emptyState({ iconName: "users", title: "No students to report on", text: "Add students first." })}</div>`;
        if (from || to) toast(`Read ${formatNumber(R.txRead || 0)} transactions for this range.`, "info", 2500);
        $("#r-actions").hidden = !rows.length;
      } else {
        const id = sel.value;
        if (!id) { out.innerHTML = ""; return toast("Select a student first.", "error"); }
        const { student, txs } = await loadLedger(id, from, to);
        if (!ctx.alive()) return;
        R.current = { kind: "student", student, txs };
        out.innerHTML = `<div class="scroll-x">${studentSheet(student, txs, from, to)}</div>`;
        $("#r-actions").hidden = false;
      }
    } catch (e) {
      console.error(e);
      if (!ctx.alive()) return;
      out.innerHTML = errorState(friendlyError(e));
      out.querySelector("[data-retry]")?.addEventListener("click", run);
    } finally {
      setBusy(btn, false);
    }
  }
  $("#r-run").addEventListener("click", run);
}
