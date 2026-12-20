// Student detail + ledger.
// Every deposit/withdrawal is ONE server function (record_transaction) that writes:
//   1. the new ledger entry          (transactions)
//   2. the student's balance/totals  (students)
//   3. the dashboard summary         (institution_stats)
// in a single database transaction, so they can never drift apart.
import { supabase, rpc, uuid, mapStudent, mapTx, fail } from "./db.js";
import { APP } from "./config.js";
import {
  esc, formatINR, formatPhone, fmtDate, fmtTime, todayStr, timeStr, waLink, initials,
} from "./utils.js";
import {
  icon, toast, openModal, confirmDialog, setBusy, countUp, staggerIn, skeletonLines, emptyState,
  errorState, friendlyError, successMark,
} from "./ui.js";
import { openStudentForm, openPinDialog, archiveStudent, restoreStudent } from "./students.js";
import { state, can } from "./state.js";

const MAX_AMOUNT = 10000000; // ₹1 crore per entry (the server checks this too)
let L = null;

export function cleanup() {
  L = null;
}

// ---- WhatsApp messages ----------------------------------------------------------------
// Written to be read by a parent: polite, complete, and quotable to another guardian.
function schoolName() {
  return state.institution?.name || APP.name;
}

function guardianIntro() {
  return `Dear Parent / Guardian,\n\nGreetings from ${schoolName()}.`;
}

function studentLine(student) {
  return student.grade
    ? `Student: ${student.name} (Class ${student.grade})`
    : `Student: ${student.name}`;
}

function guardianClose() {
  return `\n\nPlease keep this message for your records. If anything looks incorrect, please contact the school office.\n\nWarm regards,\n${schoolName()}`;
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
  const res = await rpc("record_transaction", {
    p_student_id: studentId,
    p_type: type,
    p_amount: amount,
    p_note: note,
    p_reason: reason,
    p_client_ref: uuid(),
  });
  const tx = mapTx(res?.tx);
  const totals = res?.totals
    ? {
        balance: Number(res.totals.balance) || 0,
        totalDeposits: Number(res.totals.totalDeposits) || 0,
        totalWithdrawals: Number(res.totals.totalWithdrawals) || 0,
      }
    : {
        balance: tx ? tx.balanceAfter : 0,
        totalDeposits: 0,
        totalWithdrawals: 0,
      };
  return { tx, duplicate: !!res?.duplicate, totals };
}

export async function reverseTransaction(txId, reason) {
  const res = await rpc("reverse_transaction", {
    p_tx_id: txId,
    p_reason: reason,
    p_client_ref: uuid(),
  });
  const tx = mapTx(res?.tx);
  const totals = res?.totals
    ? {
        balance: Number(res.totals.balance) || 0,
        totalDeposits: Number(res.totals.totalDeposits) || 0,
        totalWithdrawals: Number(res.totals.totalWithdrawals) || 0,
      }
    : null;
  return { tx, duplicate: !!res?.duplicate, totals };
}

function openReverseDialog(tx) {
  const s = L.student;
  const { el, close } = openModal(`
    <form id="reverse-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.4rem">
        <h3 class="modal-title">Reverse entry</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <p class="text-muted" style="font-size:.88rem;margin-bottom:1rem">
        This creates a new opposite entry. The original stays in the history.
      </p>
      <div class="space-y-4">
        <div class="notice">
          <b>${tx.type === "deposit" ? "Deposit" : "Withdrawal"}</b> of ${formatINR(tx.amount)} on ${esc(fmtDate(tx.date))}.
        </div>
        <div>
          <label class="label" for="r-reason">Reason for reversal *</label>
          <textarea id="r-reason" class="input" maxlength="300" placeholder="Why is this entry being reversed?"></textarea>
          <p class="field-error" data-err="reason"></p>
        </div>
        <div class="notice notice-warn">This cannot be undone. The balance will change by ${formatINR(tx.amount)}.</div>
      </div>
      <p class="field-error" id="r-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-neg-solid" id="r-submit">Reverse entry</button>
      </div>
    </form>`);

  const $ = (q) => el.querySelector(q);
  $("#reverse-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const reasonErr = $('[data-err="reason"]');
    reasonErr.textContent = "";
    $("#r-err").textContent = "";
    const reason = $("#r-reason").value.trim();
    if (reason.length < 3) { reasonErr.textContent = "A reason is required (at least 3 characters)."; return; }

    const confirmed = await confirmDialog({
      title: "Confirm reversal",
      message: `Reverse the ${tx.type === "deposit" ? "deposit" : "withdrawal"} of <b>${formatINR(tx.amount)}</b>? A new opposite entry will be added.`,
      confirmText: "Yes, reverse it",
      tone: "danger",
    });
    if (!confirmed) return;

    const btn = $("#r-submit");
    setBusy(btn, true, "Reversing…");
    const before = L.student.balance;
    try {
      const res = await reverseTransaction(tx.id, reason);
      if (res.duplicate) { toast("This entry was already reversed.", "info"); close(); return; }
      Object.assign(L.student, res.totals);
      if (res.tx) L.items.unshift(res.tx);
      paintProfile();
      paintLedger();
      toast("Entry reversed.", "success");
      close();
    } catch (err) {
      console.error(err);
      setBusy(btn, false);
      $("#r-err").textContent = friendlyError(err);
    }
  });
}

// ---- Rendering ----------------------------------------------------------------------
function paintProfile() {
  const s = L.student;
  const el = L.root.querySelector("#profile");
  const archived = !!s.archived;
  const waHref = waLink(s.phone, balanceMessage(s));
  const canTx = can("record_transactions");
  const canRegister = can("register_students");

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
          <button class="btn btn-pos" data-money="deposit" ${archived || !canTx ? "disabled" : ""}>${icon("down", "w-4 h-4")} Deposit</button>
          <button class="btn btn-neg" data-money="withdraw" ${archived || !canTx ? "disabled" : ""}>${icon("up", "w-4 h-4")} Withdraw</button>
          <a class="btn btn-wa" href="${esc(waHref)}" target="_blank" rel="noopener noreferrer" title="Send the current account status">${icon("chat", "w-4 h-4")} WhatsApp</a>
          <a class="btn btn-ghost" href="#/reports?student=${esc(s.id)}">${icon("report", "w-4 h-4")} Report</a>
          ${canRegister ? `<button class="btn btn-ghost" data-act="pin">${icon("key", "w-4 h-4")} ${/^\d{4}$/.test(String(s.pin ?? "")) ? `PIN ${esc(s.pin)}` : "Create PIN"}</button>
          <button class="btn btn-ghost" data-act="edit">${icon("edit", "w-4 h-4")} Edit</button>
          ${archived
            ? `<button class="btn btn-ghost" data-act="restore">${icon("restore", "w-4 h-4")} Restore</button>`
            : `<button class="btn btn-ghost" data-act="archive" style="color:var(--neg)">${icon("archive", "w-4 h-4")} Archive</button>`}` : ""}
        </div>
        ${!canTx && !archived ? `<p class="field-hint" style="margin-top:.7rem">Your account does not have permission to record transactions.</p>` : ""}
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

function txRow(t, isNew = false, reversedIds = new Set()) {
  const dep = t.type === "deposit";
  const detail = dep ? t.note || "" : t.reason || "";
  const href = waLink(L.student.phone, txMessage(L.student, t));
  const alreadyReversed = reversedIds.has(t.id);
  const isReversal = !!t.reversalOf;
  const canReverse = can("record_transactions") && !L.student.archived && !alreadyReversed;
  const reverseBtn = canReverse
    ? `<button class="icon-btn" style="width:1.7rem;height:1.7rem;color:var(--neg)" data-act="reverse" data-tx="${esc(t.id)}" aria-label="Reverse this entry" title="Reverse this entry">${icon("undo", "w-4 h-4")}</button>`
    : "";
  const reversedBadge = alreadyReversed
    ? `<span class="badge badge-muted" title="This entry has been reversed">Reversed</span>`
    : (isReversal ? `<span class="badge badge-muted" title="Reversal of an earlier entry">Reversal</span>` : "");
  return `<div class="trow ${isNew ? "row-new" : ""}" ${t.createdByEmail ? `title="Entered by ${esc(t.createdByEmail)}"` : ""}>
    <div class="t-info">
      <div class="flex items-center gap-2 flex-wrap">
        <span class="badge ${dep ? "badge-pos" : "badge-neg"}">${dep ? "Deposit" : "Withdrawal"}</span>
        ${reversedBadge}
        <span style="font-size:.9rem;word-break:break-word">${detail ? esc(detail) : `<span class="text-muted">No note</span>`}</span>
        <a class="icon-btn" style="width:1.7rem;height:1.7rem" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Send this update on WhatsApp" title="Send this update on WhatsApp">${icon("chat", "w-4 h-4")}</a>
        ${reverseBtn}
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
  const reversedIds = new Set(L.items.filter((t) => t.reversalOf).map((t) => t.reversalOf));
  list.innerHTML =
    `<div class="trow trow-head"><div>When</div><div>Details</div><div style="text-align:right">Amount</div><div style="text-align:right">Balance</div></div>` +
    L.items.map((t) => txRow(t, t.id === newId, reversedIds)).join("");
  more.hidden = !L.hasMore;
  setBusy(more.querySelector("button"), false);
}

async function loadHistory(reset) {
  if (!L) return;
  const my = ++L.seq;
  if (reset) {
    L.items = [];
    L.error = "";
    L.loading = true;
    paintLedger();
  } else {
    setBusy(L.root.querySelector("#tx-more button"), true, "Loading…");
  }
  try {
    const from = reset ? 0 : L.items.length;
    const { data, error } = await supabase
      .from("transactions")
      .select("*")
      .eq("student_id", L.student.id)
      .order("created_at", { ascending: false })
      .range(from, from + APP.pageSize);
    if (error) throw fail(error);
    if (!L || my !== L.seq || !L.ctx.alive()) return;
    L.loading = false;
    const rows = data || [];
    L.hasMore = rows.length > APP.pageSize;
    L.items.push(...rows.slice(0, APP.pageSize).map(mapTx));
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
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { err: "Use rupees with up to 2 decimals (example: 150 or 150.50)." };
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
          <input id="m-amt" class="input money" style="font-size:1.35rem;font-weight:600" inputmode="decimal" autocomplete="off" placeholder="0" />
          <p class="field-hint money" id="m-preview">&nbsp;</p>
          <p class="field-error" data-err="amt"></p>
        </div>
        ${isDep
          ? `<div><label class="label" for="m-note">Note (optional)</label><input id="m-note" class="input" maxlength="300" autocomplete="off" placeholder="e.g. Term 2 pocket money" /></div>`
          : `<div><label class="label" for="m-reason">Reason *</label><textarea id="m-reason" class="input" maxlength="300" placeholder="Why is this money being withdrawn?"></textarea><p class="field-error" data-err="reason"></p></div>`}
        <p class="field-hint">Recorded automatically: <b>${esc(fmtDate(todayStr(now)))}, ${esc(fmtTime(timeStr(now)))}</b></p>
        <div class="notice">Entries can't be edited or deleted. If you make a mistake, ask an admin to reverse the entry.</div>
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
    amtInput.value = amtInput.value.replace(/[^\d.]/g, "").replace(/\.(?=.*\.)/g, "").replace(/^(\d+\.\d{2}).+$/, "$1");
    const r = parseAmount(amtInput.value);
    $("#m-preview").textContent = r.n ? formatINR(r.n) : " ";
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
  L = { root, ctx, student: null, items: [], hasMore: false, seq: 0, loading: false, error: "", shownBalance: null };

  root.innerHTML = `
    <div style="margin-bottom:1rem"><a class="btn btn-ghost btn-sm" href="#/students">${icon("back", "w-4 h-4")} Students</a></div>
    <div class="card card-pad"><div class="skel" style="height:1.6rem;width:40%"></div><div class="skel" style="height:6rem;margin-top:1rem"></div></div>`;

  let row;
  try {
    const { data, error } = await supabase.from("students").select("*").eq("id", id).maybeSingle();
    if (error) throw fail(error);
    row = data;
  } catch (e) {
    if (!ctx.alive()) return;
    root.innerHTML = errorState(friendlyError(e));
    root.querySelector("[data-retry]")?.addEventListener("click", ctx.reload);
    return;
  }
  if (!ctx.alive()) return;

  if (!row) {
    root.innerHTML = `<div class="card card-pad">${emptyState({
      iconName: "users", title: "Student not found", text: "This student may have been removed from the link you opened.",
      actionHtml: `<a class="btn btn-primary" href="#/students">Back to students</a>`,
    })}</div>`;
    return;
  }
  L.student = mapStudent(row);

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

  root.addEventListener("click", async (e) => {
    const rev = e.target.closest("[data-act=\"reverse\"]");
    if (!rev) return;
    const txId = rev.dataset.tx;
    const tx = L.items.find((t) => t.id === txId);
    if (tx) openReverseDialog(tx);
  });

  root.querySelector("#profile").addEventListener("click", async (e) => {
    const money = e.target.closest("[data-money]");
    if (money && !money.disabled) return openMoney(money.dataset.money);
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "pin") {
      openPinDialog({ student: L.student, onSaved: (pin) => { L.student.pin = pin; paintProfile(); } });
    } else if (act === "edit") {
      openStudentForm({ student: L.student, onSaved: (u) => { if (u) Object.assign(L.student, u); paintProfile(); paintLedger(); } });
    } else if (act === "archive") {
      if (await archiveStudent(L.student)) { L.student.archived = true; paintProfile(); paintLedger(); }
    } else if (act === "restore") {
      if (await restoreStudent(L.student)) { L.student.archived = false; paintProfile(); paintLedger(); }
    }
  });

  await loadHistory(true);
}
