// Student detail + ledger.
// Every deposit/withdrawal is ONE Firestore transaction that writes:
//   1. the new ledger entry          (students/{id}/transactions/{txId})  create-only
//   2. the student's balance/totals  (students/{id})
//   3. the dashboard summary         (meta/summary)
// The security rules verify that all three agree, so they can never drift apart.
import {
  db, collection, doc, getDoc, getDocs, query, orderBy, limit, startAfter,
  runTransaction, serverTimestamp, increment,
} from "./firebase.js";
import { APP } from "./config.js";
import {
  esc, formatINR, formatPhone, fmtDate, fmtTime, todayStr, timeStr, waLink, initials, AppError,
} from "./utils.js";
import {
  icon, toast, openModal, confirmDialog, setBusy, countUp, staggerIn, skeletonLines, emptyState,
  errorState, friendlyError, successMark,
} from "./ui.js";
import { openStudentForm, openPinDialog, archiveStudent, restoreStudent } from "./students.js";
import { state } from "./state.js";

const MAX_AMOUNT = 10000000; // ₹1 crore per entry (matches firestore.rules)
let L = null;

export function cleanup() {
  L = null;
}

// ---- WhatsApp messages ----------------------------------------------------------------
// Written to be read by a parent: polite, complete, and quotable to another guardian.
function guardianIntro() {
  return `Dear Parent / Guardian,\n\nGreetings from ${APP.schoolName}.`;
}

function studentLine(student) {
  return student.grade
    ? `Student: ${student.name} (Class ${student.grade})`
    : `Student: ${student.name}`;
}

function guardianClose() {
  return `\n\nPlease keep this message for your records. If anything looks incorrect, please contact the school office.\n\nWarm regards,\n${APP.schoolName}`;
}

export function txMessage(student, tx) {
  const lines = [
    guardianIntro(),
    "",
    "This is an update on your child's account with us.",
    "",
    studentLine(student),
    tx.type === "deposit"
      ? `Amount received: ${formatINR(tx.amount)}`
      : `Amount used: ${formatINR(tx.amount)}`,
    `Date: ${fmtDate(tx.date)}`,
  ];
  if (tx.type === "deposit") {
    if (tx.note) lines.push(`Note: ${tx.note}`);
    lines.push(`Balance available: ${formatINR(tx.balanceAfter)}`);
    lines.push(`\nThis payment has been added to your child's balance.`);
  } else {
    if (tx.reason) lines.push(`Reason: ${tx.reason}`);
    lines.push(`Balance available: ${formatINR(tx.balanceAfter)}`);
    lines.push(`\nThis amount has been deducted from your child's balance as recorded in the school ledger.`);
  }
  return lines.join("\n") + guardianClose();
}

export function balanceMessage(student) {
  return [
    guardianIntro(),
    "",
    "Here is the current status of your child's account with us.",
    "",
    studentLine(student),
    `Balance available: ${formatINR(student.balance)}`,
    `As on: ${fmtDate(todayStr())}`,
    "",
    "This balance is held for your child's school expenses and will be adjusted as payments and purchases are recorded.",
  ].join("\n") + guardianClose();
}

// ---- The money write -------------------------------------------------------------------
export async function addTransaction(studentId, { type, amount, note = "", reason = "" }) {
  const now = new Date();
  const date = todayStr(now);
  const time = timeStr(now);

  return runTransaction(db, async (t) => {
    const sRef = doc(db, "students", studentId);
    const mRef = doc(db, "meta", "summary");
    const sSnap = await t.get(sRef);
    const mSnap = await t.get(mRef);
    if (!sSnap.exists()) throw new AppError("This student no longer exists.");
    if (!mSnap.exists()) throw new AppError("The dashboard summary is missing. Reload the page and try again.");

    const s = sSnap.data();
    if (s.archived) throw new AppError("Archived students can't receive new entries. Restore the student first.");

    const balance = Number(s.balance) || 0;
    if (type === "withdraw" && amount > balance) {
      throw new AppError(`Insufficient balance. Available: ${formatINR(balance)}.`);
    }

    const dep = Number(s.totalDeposits) || 0;
    const wd = Number(s.totalWithdrawals) || 0;
    const newBalance = type === "deposit" ? balance + amount : balance - amount;
    const newDep = type === "deposit" ? dep + amount : dep;
    const newWd = type === "withdraw" ? wd + amount : wd;

    const txRef = doc(collection(sRef, "transactions"));
    t.set(txRef, {
      type, amount, note, reason,
      balanceAfter: newBalance,
      date, time,
      createdAt: serverTimestamp(),
      createdBy: state.user.uid,
      createdByEmail: state.user.email,
    });
    t.update(sRef, {
      balance: newBalance,
      totalDeposits: newDep,
      totalWithdrawals: newWd,
      lastTxId: txRef.id,
      updatedAt: serverTimestamp(),
    });

    const summary = { txCount: increment(1), updatedAt: serverTimestamp() };
    if (type === "deposit") {
      summary.totalDeposits = increment(amount);
      summary.netBalance = increment(amount);
      summary["depositsByDay.d" + date.replaceAll("-", "")] = increment(amount);
    } else {
      summary.totalWithdrawals = increment(amount);
      summary.netBalance = increment(-amount);
    }
    t.update(mRef, summary);

    return {
      tx: {
        id: txRef.id, type, amount, note, reason, balanceAfter: newBalance, date, time,
        createdByEmail: state.user.email,
      },
      totals: { balance: newBalance, totalDeposits: newDep, totalWithdrawals: newWd },
    };
  });
}

// ---- Rendering ----------------------------------------------------------------------
function paintProfile() {
  const s = L.student;
  const el = L.root.querySelector("#profile");
  const archived = !!s.archived;
  const waHref = waLink(s.phone, balanceMessage(s));

  el.innerHTML = `
    ${archived ? `<div class="notice notice-warn" style="margin-bottom:1rem">${icon("archive", "w-4 h-4")} <b>Archived.</b> History is kept. Restore this student to record new deposits or withdrawals.</div>` : ""}
    <div class="grid gap-4 lg:grid-cols-[1fr_21rem]">
      <div class="card card-pad" data-reveal>
        <div class="flex items-start gap-4">
          <div class="stat-icon" style="width:3.4rem;height:3.4rem;border-radius:1.1rem;background:var(--accent-soft);color:var(--accent);font-family:Fraunces,serif;font-weight:600;font-size:1.15rem">${esc(initials(s.name))}</div>
          <div style="min-width:0;flex:1">
            <h1 class="page-title" style="word-break:break-word">${esc(s.name)}</h1>
            <div class="flex flex-wrap items-center gap-2" style="margin-top:.45rem">
              ${s.code ? `<span class="badge badge-muted money">${esc(s.code)}</span>` : ""}
              ${s.grade ? `<span class="badge badge-muted">Class ${esc(s.grade)}</span>` : ""}
              ${archived ? `<span class="badge badge-warn">Archived</span>` : `<span class="badge badge-pos">Active</span>`}
            </div>
          </div>
        </div>
        <dl class="grid sm:grid-cols-2 gap-x-6 gap-y-3" style="margin-top:1.25rem;font-size:.9rem">
          <div><dt class="stat-label">Parent</dt><dd>${esc(s.parentName || "—")}</dd></div>
          <div><dt class="stat-label">WhatsApp</dt><dd class="money"><a href="tel:${esc(s.phone)}" style="color:inherit">${esc(formatPhone(s.phone))}</a></dd></div>
          ${s.notes ? `<div class="sm:col-span-2"><dt class="stat-label">Notes</dt><dd style="white-space:pre-wrap">${esc(s.notes)}</dd></div>` : ""}
        </dl>
        <div class="flex flex-wrap gap-2" style="margin-top:1.4rem">
          <button class="btn btn-pos" data-money="deposit" ${archived ? "disabled" : ""}>${icon("down", "w-4 h-4")} Deposit</button>
          <button class="btn btn-neg" data-money="withdraw" ${archived ? "disabled" : ""}>${icon("up", "w-4 h-4")} Withdraw</button>
          <a class="btn btn-wa" href="${esc(waHref)}" target="_blank" rel="noopener noreferrer" title="Send the current account status">${icon("chat", "w-4 h-4")} WhatsApp</a>
          <a class="btn btn-ghost" href="#/reports?student=${esc(s.id)}">${icon("report", "w-4 h-4")} Report</a>
          <button class="btn btn-ghost" data-act="pin">${icon("key", "w-4 h-4")} ${/^\d{4}$/.test(String(s.pin ?? "")) ? `PIN ${esc(s.pin)}` : "Create PIN"}</button>
          <button class="btn btn-ghost" data-act="edit">${icon("edit", "w-4 h-4")} Edit</button>
          ${archived
            ? `<button class="btn btn-ghost" data-act="restore">${icon("restore", "w-4 h-4")} Restore</button>`
            : `<button class="btn btn-ghost" data-act="archive" style="color:var(--neg)">${icon("archive", "w-4 h-4")} Archive</button>`}
        </div>
      </div>

      <div class="card card-pad hero-card" data-reveal>
        <div class="stat-label">Current balance</div>
        <div class="stat-value money" id="balance" style="font-size:2.4rem">–</div>
        <div class="grid grid-cols-2 gap-3" style="margin-top:1.1rem;font-size:.82rem">
          <div style="background:rgba(255,255,255,.14);border-radius:.8rem;padding:.6rem .75rem"><div style="opacity:.8">Deposited</div><div class="money font-semibold" id="tot-dep">${formatINR(s.totalDeposits)}</div></div>
          <div style="background:rgba(255,255,255,.14);border-radius:.8rem;padding:.6rem .75rem"><div style="opacity:.8">Withdrawn</div><div class="money font-semibold" id="tot-wd">${formatINR(s.totalWithdrawals)}</div></div>
        </div>
      </div>
    </div>`;
  staggerIn(el);
  countUp(el.querySelector("#balance"), s.balance, { from: L.shownBalance ?? 0 });
  L.shownBalance = s.balance;
}

function txRow(t, isNew = false) {
  const dep = t.type === "deposit";
  const detail = dep ? t.note || "" : t.reason || "";
  const href = waLink(L.student.phone, txMessage(L.student, t));
  return `<div class="trow ${isNew ? "row-new" : ""}" ${t.createdByEmail ? `title="Entered by ${esc(t.createdByEmail)}"` : ""}>
    <div class="t-info">
      <div class="flex items-center gap-2 flex-wrap">
        <span class="badge ${dep ? "badge-pos" : "badge-neg"}">${dep ? "Deposit" : "Withdrawal"}</span>
        <span style="font-size:.9rem;word-break:break-word">${detail ? esc(detail) : `<span class="text-muted">No note</span>`}</span>
        <a class="icon-btn" style="width:1.7rem;height:1.7rem" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Send this update on WhatsApp" title="Send this update on WhatsApp">${icon("chat", "w-4 h-4")}</a>
      </div>
    </div>
    <div class="t-when money">${esc(fmtDate(t.date))} · ${esc(fmtTime(t.time))}</div>
    <div class="t-amt money ${dep ? "text-pos" : "text-neg"}">${dep ? "+" : "−"}${formatINR(t.amount)}</div>
    <div class="t-bal money"><span class="md:hidden">Bal </span>${formatINR(t.balanceAfter)}</div>
  </div>`;
}

function paintLedger({ newId = "" } = {}) {
  const list = L.root.querySelector("#tx-list");
  const more = L.root.querySelector("#tx-more");
  if (L.error) {
    list.innerHTML = `<div style="padding:1rem">${errorState(L.error)}</div>`;
    list.querySelector("[data-retry]")?.addEventListener("click", () => loadHistory(true));
    more.hidden = true;
    return;
  }
  if (L.loading && !L.items.length) {
    list.innerHTML = skeletonLines(4, "2.8rem");
    more.hidden = true;
    return;
  }
  if (!L.items.length) {
    list.innerHTML = emptyState({
      iconName: "inbox",
      title: "No transactions yet",
      text: L.student.archived ? "Restore this student to start recording deposits." : "Record the first deposit to start this student's ledger.",
    });
    more.hidden = true;
    return;
  }
  list.innerHTML =
    `<div class="trow trow-head"><div>When</div><div>Details</div><div style="text-align:right">Amount</div><div style="text-align:right">Balance</div></div>` +
    L.items.map((t) => txRow(t, t.id === newId)).join("");
  more.hidden = !L.hasMore;
  setBusy(more.querySelector("button"), false);
}

async function loadHistory(reset) {
  if (!L) return;
  const my = ++L.seq;
  if (reset) {
    L.items = [];
    L.cursor = null;
    L.error = "";
    L.loading = true;
    paintLedger();
  } else {
    setBusy(L.root.querySelector("#tx-more button"), true, "Loading…");
  }
  try {
    const cons = [orderBy("createdAt", "desc")];
    if (L.cursor) cons.push(startAfter(L.cursor));
    cons.push(limit(APP.pageSize + 1));
    const snap = await getDocs(query(collection(db, "students", L.student.id, "transactions"), ...cons));
    if (!L || my !== L.seq || !L.ctx.alive()) return;
    L.loading = false;
    L.hasMore = snap.docs.length > APP.pageSize;
    const page = snap.docs.slice(0, APP.pageSize);
    if (page.length) L.cursor = page[page.length - 1];
    L.items.push(...page.map((d) => ({ id: d.id, ...d.data() })));
    paintLedger();
  } catch (e) {
    if (!L || my !== L.seq) return;
    console.error(e);
    L.loading = false;
    if (reset) {
      L.error = friendlyError(e);
      paintLedger();
    } else {
      setBusy(L.root.querySelector("#tx-more button"), false);
      toast(friendlyError(e), "error");
    }
  }
}

// ---- Deposit / withdraw dialog ------------------------------------------------------
function parseAmount(raw) {
  const s = String(raw).replace(/[,\s₹]/g, "");
  if (!s) return { err: "Enter an amount." };
  if (!/^\d+$/.test(s)) return { err: "Whole rupees only (no decimals or symbols)." };
  const n = Number(s);
  if (n <= 0) return { err: "Amount must be greater than zero." };
  if (n > MAX_AMOUNT) return { err: `Amount is too large (maximum ${formatINR(MAX_AMOUNT)} per entry).` };
  return { n };
}

function openMoney(type) {
  const s = L.student;
  const isDep = type === "deposit";
  const now = new Date();

  const { el, close } = openModal(`
    <form id="money-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.4rem">
        <h3 class="modal-title">${isDep ? "Add deposit" : "Record withdrawal"}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <p class="text-muted" style="font-size:.88rem;margin-bottom:1rem">${esc(s.name)} · Balance <b class="money" style="color:var(--text)">${formatINR(s.balance)}</b></p>
      <div class="space-y-4">
        <div>
          <label class="label" for="m-amt">Amount (₹) *</label>
          <input id="m-amt" class="input money" style="font-size:1.35rem;font-weight:600" inputmode="numeric" autocomplete="off" placeholder="0" />
          <p class="field-hint money" id="m-preview">&nbsp;</p>
          <p class="field-error" data-err="amt"></p>
        </div>
        ${isDep
          ? `<div><label class="label" for="m-note">Note (optional)</label><input id="m-note" class="input" maxlength="300" autocomplete="off" placeholder="e.g. Term 2 pocket money" /></div>`
          : `<div><label class="label" for="m-reason">Reason *</label><textarea id="m-reason" class="input" maxlength="300" placeholder="Why is this money being withdrawn?"></textarea><p class="field-error" data-err="reason"></p></div>`}
        <p class="field-hint">Recorded automatically: <b>${esc(fmtDate(todayStr(now)))}, ${esc(fmtTime(timeStr(now)))}</b></p>
        <div class="notice">Entries can't be edited or deleted. If you make a mistake, add a correcting entry.</div>
      </div>
      <p class="field-error" id="m-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn ${isDep ? "btn-pos" : "btn-neg-solid"}" id="m-submit">Review ${isDep ? "deposit" : "withdrawal"}</button>
      </div>
    </form>`);

  const $ = (q) => el.querySelector(q);
  const amtInput = $("#m-amt");
  amtInput.addEventListener("input", () => {
    amtInput.value = amtInput.value.replace(/[^\d]/g, "");
    const r = parseAmount(amtInput.value);
    $("#m-preview").textContent = r.n ? formatINR(r.n) : " ";
    $('[data-err="amt"]').textContent = "";
  });

  $("#money-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $('[data-err="amt"]').textContent = "";
    $("#m-err").textContent = "";
    const reasonErr = $('[data-err="reason"]');
    if (reasonErr) reasonErr.textContent = "";

    const a = parseAmount(amtInput.value);
    let ok = true;
    if (a.err) { $('[data-err="amt"]').textContent = a.err; ok = false; }
    if (!a.err && !isDep && a.n > s.balance) {
      $('[data-err="amt"]').textContent = `Not enough balance. Available: ${formatINR(s.balance)}.`;
      ok = false;
    }
    const reason = isDep ? "" : $("#m-reason").value.trim();
    if (!isDep && reason.length < 3) {
      reasonErr.textContent = "A reason is required (at least 3 characters).";
      ok = false;
    }
    if (!ok) return;
    const note = isDep ? $("#m-note").value.trim() : "";

    const newBal = isDep ? s.balance + a.n : s.balance - a.n;
    const confirmed = await confirmDialog({
      title: isDep ? "Confirm deposit" : "Confirm withdrawal",
      message: `
        <div style="font-size:1.6rem;font-weight:600;color:var(--text)" class="money">${isDep ? "+" : "−"}${formatINR(a.n)}</div>
        <div style="margin:.35rem 0">${isDep ? "Deposit to" : "Withdraw from"} <b style="color:var(--text)">${esc(s.name)}</b>. New balance: <b class="money" style="color:var(--text)">${formatINR(newBal)}</b>.</div>
        ${!isDep ? `<div>Reason: <i>${esc(reason)}</i></div>` : note ? `<div>Note: <i>${esc(note)}</i></div>` : ""}
        <div class="notice notice-warn" style="margin-top:.8rem">This entry is permanent. It can't be edited or deleted later.</div>`,
      confirmText: isDep ? "Yes, save deposit" : "Yes, save withdrawal",
      tone: isDep ? "pos" : "danger",
    });
    if (!confirmed) return;

    const btn = $("#m-submit");
    setBusy(btn, true, "Saving…");
    const before = s.balance;
    try {
      const res = await addTransaction(s.id, { type, amount: a.n, note, reason });
      // Update the page from the committed result (no extra reads).
      Object.assign(L.student, res.totals);
      L.items.unshift(res.tx);
      paintProfile();
      paintLedger({ newId: res.tx.id });

      const msgLink = waLink(L.student.phone, txMessage(L.student, res.tx));
      el.innerHTML = `
        <div style="text-align:center;padding:.6rem 0 .2rem">
          ${successMark(isDep ? "pos" : "neg")}
          <h3 class="modal-title success-pop" style="margin-top:.9rem">${isDep ? "Deposit saved" : "Withdrawal saved"}</h3>
          <p class="text-muted success-pop" style="font-size:.9rem;margin-top:.25rem">${isDep ? "+" : "−"}${formatINR(a.n)} · ${esc(s.name)}</p>
          <div class="text-muted" style="font-size:.78rem;margin-top:1rem">New balance</div>
          <div class="money font-semibold" id="new-bal" style="font-size:2rem">${formatINR(before)}</div>
          <div class="flex flex-col gap-2" style="margin-top:1.3rem">
            <a class="btn btn-wa" href="${esc(msgLink)}" target="_blank" rel="noopener noreferrer">${icon("chat", "w-4 h-4")} Send on WhatsApp</a>
            <button class="btn btn-ghost" data-close>Done</button>
          </div>
        </div>`;
      countUp(el.querySelector("#new-bal"), res.totals.balance, { from: before, duration: 900 });
    } catch (err) {
      console.error(err);
      setBusy(btn, false);
      $("#m-err").textContent = friendlyError(err);
    }
  });
}

// ---- Page -----------------------------------------------------------------------------
export async function render(root, ctx) {
  const id = decodeURIComponent(ctx.args[0] || "");
  L = { root, ctx, student: null, items: [], cursor: null, hasMore: false, seq: 0, loading: false, error: "", shownBalance: null };

  root.innerHTML = `
    <div style="margin-bottom:1rem"><a class="btn btn-ghost btn-sm" href="#/students">${icon("back", "w-4 h-4")} Students</a></div>
    <div class="card card-pad"><div class="skel" style="height:1.6rem;width:40%"></div><div class="skel" style="height:6rem;margin-top:1rem"></div></div>`;

  let snap;
  try {
    snap = await getDoc(doc(db, "students", id));
  } catch (e) {
    if (!ctx.alive()) return;
    root.innerHTML = errorState(friendlyError(e));
    root.querySelector("[data-retry]")?.addEventListener("click", ctx.reload);
    return;
  }
  if (!ctx.alive()) return;

  if (!snap.exists()) {
    root.innerHTML = `<div class="card card-pad">${emptyState({
      iconName: "users", title: "Student not found", text: "This student may have been removed from the link you opened.",
      actionHtml: `<a class="btn btn-primary" href="#/students">Back to students</a>`,
    })}</div>`;
    return;
  }
  L.student = { id: snap.id, ...snap.data() };

  root.innerHTML = `
    <div style="margin-bottom:1rem"><a class="btn btn-ghost btn-sm" href="#/students${L.student.archived ? "?tab=archived" : ""}">${icon("back", "w-4 h-4")} Students</a></div>
    <div id="profile"></div>
    <div class="card" style="margin-top:1rem" data-reveal>
      <div class="flex items-center justify-between" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
        <h2 class="font-display" style="font-size:1.2rem;font-weight:600">Transaction history</h2>
        <span class="text-muted" style="font-size:.78rem">Newest first · permanent record</span>
      </div>
      <div id="tx-list" aria-live="polite"></div>
      <div id="tx-more" hidden style="padding:1rem;text-align:center;border-top:1px solid var(--line)"><button class="btn btn-ghost" type="button">Load older entries</button></div>
    </div>`;

  paintProfile();
  paintLedger();
  root.querySelector("#tx-more button").addEventListener("click", () => loadHistory(false));

  root.querySelector("#profile").addEventListener("click", async (e) => {
    const money = e.target.closest("[data-money]");
    if (money && !money.disabled) return openMoney(money.dataset.money);
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "pin") {
      openPinDialog({ student: L.student, onSaved: (pin) => { L.student.pin = pin; paintProfile(); } });
    } else if (act === "edit") {
      openStudentForm({ student: L.student, onSaved: (u) => { Object.assign(L.student, u); paintProfile(); paintLedger(); } });
    } else if (act === "archive") {
      if (await archiveStudent(L.student)) { L.student.archived = true; paintProfile(); paintLedger(); }
    } else if (act === "restore") {
      if (await restoreStudent(L.student)) { L.student.archived = false; paintProfile(); paintLedger(); }
    }
  });

  await loadHistory(true);
}
