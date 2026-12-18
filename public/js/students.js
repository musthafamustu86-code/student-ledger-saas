// Students: paginated list with search + class filter, add/edit form, archive/restore.
// Students are NEVER hard-deleted. Archiving flips `archived`, keeps the ledger intact,
// and adjusts the dashboard summary in the same atomic batch.
import {
  db, collection, doc, getDocs, updateDoc, query, where, orderBy, limit, startAfter,
  writeBatch, runTransaction, serverTimestamp, increment,
} from "./firebase.js";
import { APP } from "./config.js";
import { esc, formatINR, formatPhone, normalizePhone, debounce } from "./utils.js";
import {
  icon, toast, openModal, confirmDialog, setBusy, skeletonLines, emptyState, errorState, friendlyError, staggerIn,
} from "./ui.js";
import { state } from "./state.js";

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// =============================================================================
//  Student ID code — SA-001, SA-002 ...
//  * Numbers come from meta/summary.studentSeq (atomically increased), so two
//    admins can never hand out the same ID.
//  * A code is set once and never changes, so CSV money imports always find the
//    same student even if the name is edited later.
// =============================================================================
export const CODE_RE = /^SA-[0-9]{3,}$/;

export function formatCode(n) {
  return "SA-" + String(n).padStart(3, "0");
}

export function codeNumber(code) {
  const m = /^SA-0*(\d+)$/i.exec(String(code ?? "").trim());
  return m ? Number(m[1]) : 0;
}

/** Accepts "SA-001", "sa-1", "SA 001" or "SA001" and returns "SA-001". Else "". */
export function normalizeCode(raw) {
  const s = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, "");
  const m = /^SA-?0*(\d+)$/.exec(s);
  if (!m) return "";
  const n = Number(m[1]);
  return n >= 1 ? formatCode(n) : "";
}

/** Every student (active and archived), sorted by name A to Z. */
export async function loadAllStudents() {
  const all = [];
  let cursor = null;
  for (;;) {
    const cons = [orderBy("nameLower"), limit(FETCH_PAGE)];
    if (cursor) cons.push(startAfter(cursor));
    const snap = await getDocs(query(collection(db, "students"), ...cons));
    snap.docs.forEach((d) => all.push({ id: d.id, ...d.data() }));
    if (snap.docs.length < FETCH_PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return all;
}

/** Create one student with the next free ID in a single transaction. */
async function createStudentWithCode(fields) {
  const ref = doc(collection(db, "students"));
  const mRef = doc(db, "meta", "summary");
  let code = "";
  await runTransaction(db, async (t) => {
    const snap = await t.get(mRef);
    if (!snap.exists()) throw new Error("The dashboard summary is missing. Reload the page and try again.");
    const seq = Number(snap.data().studentSeq) || 0;
    code = formatCode(seq + 1);
    t.set(ref, {
      ...fields,
      code,
      archived: false,
      balance: 0,
      totalDeposits: 0,
      totalWithdrawals: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: state.user.uid,
    });
    t.update(mRef, { studentSeq: seq + 1, totalStudents: increment(1), updatedAt: serverTimestamp() });
  });
  return { id: ref.id, code };
}

/** Give every student with no ID a code, in A to Z name order. Returns the count. */
export async function assignMissingCodes(onProgress) {
  const all = await loadAllStudents();
  const missing = all
    .filter((s) => !CODE_RE.test(String(s.code ?? "")))
    .sort((a, b) => String(a.nameLower || a.name || "").localeCompare(String(b.nameLower || b.name || "")));
  if (!missing.length) return 0;
  const highest = all.reduce((m, s) => Math.max(m, codeNumber(s.code)), 0);
  const mRef = doc(db, "meta", "summary");
  // Reserve all the numbers first, so a new student added at the same time gets a later number.
  const start = await runTransaction(db, async (t) => {
    const snap = await t.get(mRef);
    if (!snap.exists()) throw new Error("The dashboard summary is missing. Reload the page and try again.");
    const cur = Math.max(Number(snap.data().studentSeq) || 0, highest);
    t.update(mRef, { studentSeq: cur + missing.length, updatedAt: serverTimestamp() });
    return cur;
  });
  let done = 0;
  for (let i = 0; i < missing.length; i += 400) {
    const chunk = missing.slice(i, i + 400);
    const batch = writeBatch(db);
    chunk.forEach((s, j) => {
      batch.update(doc(db, "students", s.id), { code: formatCode(start + i + j + 1), updatedAt: serverTimestamp() });
    });
    await batch.commit();
    done += chunk.length;
    onProgress?.(done, missing.length);
  }
  return missing.length;
}

// =============================================================================
//  Student PIN — a 4-digit code the office can give the guardian
// =============================================================================
const PIN_RE = /^\d{4}$/;
const hasPin = (s) => PIN_RE.test(String(s?.pin ?? ""));

/** A random 4-digit PIN that is not already in `used` (leading zeros allowed). */
function newPin(used) {
  for (let i = 0; i < 800; i++) {
    const p = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    if (!used.has(p)) { used.add(p); return p; }
  }
  return String(Math.floor(Math.random() * 10000)).padStart(4, "0");
}

export function openPinDialog({ student, onSaved } = {}) {
  const current = hasPin(student) ? student.pin : "";
  const { el, close } = openModal(`
    <form id="pin-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Student PIN</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <p class="text-muted" style="font-size:.88rem;line-height:1.55">
        A 4-digit PIN for <b style="color:var(--text)">${esc(student.name)}</b>. Use it to confirm the guardian's identity at the office, or send it to them on WhatsApp from the student card.
      </p>
      ${current ? `<div class="notice" style="margin-top:.9rem">Current PIN <b class="money" style="letter-spacing:.18em;font-size:1.05rem">${esc(current)}</b></div>` : ""}
      <div style="margin-top:1rem">
        <label class="label" for="pin-input">${current ? "New PIN" : "PIN"}</label>
        <div class="flex gap-2">
          <input id="pin-input" class="input money" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="4 digits" style="letter-spacing:.3em;font-size:1.1rem" />
          <button type="button" class="btn btn-ghost" id="pin-gen" title="Generate a random PIN">${icon("refresh", "w-4 h-4")} <span class="hidden sm:inline">Generate</span></button>
        </div>
        <p class="field-hint">Any 4 digits — leading zeros are fine (e.g. 0042).</p>
        <p class="field-error" id="pin-err" role="alert"></p>
      </div>
      <div class="flex gap-2 justify-end" style="margin-top:1.2rem;flex-wrap:wrap">
        ${current ? `<button type="button" class="btn btn-ghost" id="pin-clear" style="color:var(--neg);margin-right:auto">Remove PIN</button>` : ""}
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="pin-save">Save PIN</button>
      </div>
    </form>`);

  const $ = (s) => el.querySelector(s);
  const input = $("#pin-input");
  const err = $("#pin-err");

  $("#pin-gen").addEventListener("click", () => {
    input.value = newPin(new Set());
    err.textContent = "";
    input.focus();
  });

  async function save(value, btn) {
    setBusy(btn, true, "Saving…");
    try {
      await updateDoc(doc(db, "students", student.id), {
        pin: value,
        pinSetAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      close();
      toast(value ? `PIN ${value} saved for ${student.name}.` : `PIN removed for ${student.name}.`, "success");
      onSaved?.(value);
    } catch (e) {
      console.error(e);
      setBusy(btn, false);
      err.textContent = friendlyError(e);
    }
  }

  $("#pin-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!PIN_RE.test(v)) { err.textContent = "Enter exactly 4 digits."; input.focus(); return; }
    if (v === current) { close(); return; }
    save(v, $("#pin-save"));
  });

  $("#pin-clear")?.addEventListener("click", async (e) => {
    const ok = await confirmDialog({
      title: `Remove ${student.name}'s PIN?`,
      message: `The current PIN <b class="money">${esc(current)}</b> will stop working. You can create a new one any time.`,
      confirmText: "Remove PIN",
      tone: "danger",
    });
    if (ok) save("", e.currentTarget);
  });
}

/** Create a unique random PIN for every active student who does not have one. */
async function createPinsForAll(btn) {
  const ok = await confirmDialog({
    title: "Create PINs for all students?",
    message: "Every active student without a PIN gets a unique random 4-digit PIN. Students who already have one are left unchanged.",
    confirmText: "Create PINs",
  });
  if (!ok) return;
  setBusy(btn, true, "Creating…");
  try {
    const snap = await getDocs(query(collection(db, "students"), where("archived", "==", false)));
    const used = new Set(snap.docs.map((d) => d.data().pin).filter((p) => PIN_RE.test(String(p ?? ""))));
    const need = snap.docs.filter((d) => !PIN_RE.test(String(d.data().pin ?? "")));
    if (!need.length) {
      toast("Every student already has a PIN.", "info");
      return;
    }
    let batch = writeBatch(db);
    let queued = 0;
    for (const d of need) {
      batch.update(doc(db, "students", d.id), {
        pin: newPin(used),
        pinSetAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (++queued === 400) { await batch.commit(); batch = writeBatch(db); queued = 0; }
    }
    if (queued) await batch.commit();
    toast(`${need.length} PIN${need.length === 1 ? "" : "s"} created.`, "success");
    load(true);
  } catch (e) {
    console.error(e);
    toast(friendlyError(e), "error");
  } finally {
    setBusy(btn, false);
  }
}

// =============================================================================
//  Add / edit form (also used from the student detail page)
// =============================================================================
export function openStudentForm({ student = null, onSaved } = {}) {
  const editing = !!student;
  const v = student || { name: "", grade: "", parentName: "", phone: "", notes: "" };
  const { el, close } = openModal(`
    <form id="stu-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:1rem">
        <h3 class="modal-title">${editing ? "Edit student" : "Add student"}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <div class="space-y-4">
        <div>
          <label class="label" for="f-name">Student name *</label>
          <input id="f-name" class="input" value="${esc(v.name)}" maxlength="120" autocomplete="off" />
          <p class="field-error" data-err="name"></p>
        </div>
        <div>
          <label class="label" for="f-grade">Class / grade</label>
          <input id="f-grade" class="input" value="${esc(v.grade)}" maxlength="40" list="grade-options" autocomplete="off" placeholder="e.g. 5 or 7-B" />
          <datalist id="grade-options">${APP.grades.map((g) => `<option value="${esc(g)}"></option>`).join("")}</datalist>
          <p class="field-error" data-err="grade"></p>
        </div>
        <div>
          <label class="label" for="f-parent">Parent name</label>
          <input id="f-parent" class="input" value="${esc(v.parentName)}" maxlength="120" autocomplete="off" />
          <p class="field-error" data-err="parent"></p>
        </div>
        <div>
          <label class="label" for="f-phone">Parent WhatsApp number *</label>
          <input id="f-phone" class="input money" value="${esc(v.phone ? formatPhone(v.phone) : "")}" inputmode="tel" autocomplete="off" placeholder="98765 43210" />
          <p class="field-hint" id="phone-preview"></p>
          <p class="field-error" data-err="phone"></p>
        </div>
        <div>
          <label class="label" for="f-notes">Notes</label>
          <textarea id="f-notes" class="input" maxlength="1000" placeholder="Optional">${esc(v.notes)}</textarea>
          <p class="field-error" data-err="notes"></p>
        </div>
      </div>
      <p class="field-error" id="stu-err" role="alert" style="margin-top:.75rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.2rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="stu-save">${editing ? "Save changes" : "Add student"}</button>
      </div>
    </form>`);

  const $ = (s) => el.querySelector(s);
  const phoneInput = $("#f-phone");
  const preview = $("#phone-preview");
  const showPreview = () => {
    if (!phoneInput.value.trim()) { preview.textContent = "+91 is added automatically. Spaces, dashes and a leading 0 are removed."; preview.style.color = ""; return; }
    const r = normalizePhone(phoneInput.value);
    preview.textContent = r.valid ? `Will be saved as ${formatPhone(r.value)}` : r.error;
    preview.style.color = r.valid ? "var(--pos)" : "var(--neg)";
  };
  phoneInput.addEventListener("input", showPreview);
  showPreview();

  const setErr = (k, msg) => {
    const p = el.querySelector(`[data-err="${k}"]`);
    if (p) p.textContent = msg || "";
  };

  $("#stu-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    ["name", "grade", "parent", "phone", "notes"].forEach((k) => setErr(k, ""));
    $("#stu-err").textContent = "";

    const name = clean($("#f-name").value);
    const grade = clean($("#f-grade").value);
    const parentName = clean($("#f-parent").value);
    const notes = $("#f-notes").value.trim();
    const ph = normalizePhone($("#f-phone").value);

    let ok = true;
    if (!name) { setErr("name", "Name is required."); ok = false; }
    if (!ph.valid) { setErr("phone", ph.error); ok = false; }
    if (!ok) return;

    const btn = $("#stu-save");
    setBusy(btn, true, "Saving…");
    try {
      const fields = { name, nameLower: name.toLowerCase(), grade, parentName, phone: ph.value, notes };
      if (editing) {
        await updateDoc(doc(db, "students", student.id), { ...fields, updatedAt: serverTimestamp() });
        close();
        toast("Student updated.", "success");
        onSaved?.({ ...student, ...fields });
      } else {
        const res = await createStudentWithCode(fields);
        close();
        toast(`${name} added as ${res.code}.`, "success");
        onSaved?.({ id: res.id, ...fields, code: res.code, archived: false, balance: 0, totalDeposits: 0, totalWithdrawals: 0 });
      }
    } catch (err) {
      console.error(err);
      setBusy(btn, false);
      $("#stu-err").textContent = friendlyError(err);
    }
  });
}

// =============================================================================
//  Archive / restore (batched with the dashboard summary)
// =============================================================================
export async function archiveStudent(student) {
  const ok = await confirmDialog({
    title: `Archive ${student.name}?`,
    message: `They will move to the <b>Archived</b> tab and no new entries can be added. Their ledger history and balance (<b class="money">${formatINR(student.balance)}</b>) stay exactly as they are, and you can restore them any time.`,
    confirmText: "Archive student",
    tone: "danger",
  });
  if (!ok) return false;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "students", student.id), { archived: true, updatedAt: serverTimestamp() });
    batch.update(doc(db, "meta", "summary"), {
      totalStudents: increment(-1),
      archivedStudents: increment(1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    toast(`${student.name} archived.`, "success");
    return true;
  } catch (e) {
    console.error(e);
    toast(friendlyError(e), "error");
    return false;
  }
}

export async function restoreStudent(student) {
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "students", student.id), { archived: false, updatedAt: serverTimestamp() });
    batch.update(doc(db, "meta", "summary"), {
      totalStudents: increment(1),
      archivedStudents: increment(-1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    toast(`${student.name} restored.`, "success");
    return true;
  } catch (e) {
    console.error(e);
    toast(friendlyError(e), "error");
    return false;
  }
}

// =============================================================================
//  List view
// =============================================================================
let S = null;

export function cleanup() {
  S = null;
}

const FETCH_PAGE = 500;

/**
 * Case-insensitive search anywhere in the text (not only the start).
 * Matches student name, parent name, class, and phone number.
 * Every word typed must appear in at least one of those fields.
 */
function matches(s, q, grade) {
  if (grade && clean(s.grade).toLowerCase() !== grade.toLowerCase()) return false;
  if (!q) return true;
  const phone = String(s.phone || "");
  const hay = [
    clean(s.name).toLowerCase(),
    clean(s.code).toLowerCase(),
    clean(s.parentName).toLowerCase(),
    clean(s.grade).toLowerCase(),
    phone,
    phone.replace(/\D/g, ""),
  ];
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.some((h) => h.includes(w)));
}

/** Read every student of the current tab once, then search and filter in the browser. */
async function fetchAll(tab, my) {
  const all = [];
  let cursor = null;
  for (;;) {
    const cons = [where("archived", "==", tab === "archived"), orderBy("nameLower"), limit(FETCH_PAGE)];
    if (cursor) cons.push(startAfter(cursor));
    const snap = await getDocs(query(collection(db, "students"), ...cons));
    if (!S || my !== S.seq || !S.ctx.alive()) return null;
    snap.docs.forEach((d) => all.push({ id: d.id, ...d.data() }));
    if (snap.docs.length < FETCH_PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return all;
}

function rowHtml(s) {
  const archived = S.tab === "archived";
  return `<div class="srow" data-id="${esc(s.id)}" role="link" tabindex="0" aria-label="Open ${esc(s.name)}">
    <div style="min-width:0">
      <div class="font-medium truncate">${esc(s.name)} <span class="text-muted money" style="font-size:.72rem;font-weight:500">${esc(s.code || "")}</span></div>
      <div class="text-muted truncate" style="font-size:.8rem">
        <span class="md:hidden">${s.grade ? esc(s.grade) + " · " : ""}</span>${esc(s.parentName || "—")}
      </div>
    </div>
    <div class="hidden md:block" style="font-size:.88rem">${esc(s.grade || "—")}</div>
    <div class="hidden md:block money" style="font-size:.88rem">${esc(formatPhone(s.phone))}</div>
    <div class="money font-semibold" style="text-align:right">${formatINR(s.balance)}</div>
    <div class="flex justify-end gap-1">
      <button class="icon-btn" data-act="pin" aria-label="${hasPin(s) ? `Change PIN for ${esc(s.name)}` : `Create PIN for ${esc(s.name)}`}" title="${hasPin(s) ? `PIN ${esc(s.pin)} · click to change` : "Create PIN"}">${icon("key", "w-4 h-4")}</button>
      <button class="icon-btn" data-act="edit" aria-label="Edit ${esc(s.name)}" title="Edit">${icon("edit", "w-4 h-4")}</button>
      ${archived
        ? `<button class="icon-btn" data-act="restore" aria-label="Restore ${esc(s.name)}" title="Restore">${icon("restore", "w-4 h-4")}</button>`
        : `<button class="icon-btn danger" data-act="archive" aria-label="Archive ${esc(s.name)}" title="Archive">${icon("archive", "w-4 h-4")}</button>`}
    </div>
  </div>`;
}

function paint({ skeleton = false, error = "" } = {}) {
  const list = S.root.querySelector("#stu-list");
  const more = S.root.querySelector("#stu-more");
  const count = S.root.querySelector("#stu-count");

  if (error) {
    list.innerHTML = `<div style="padding:1rem">${errorState(error)}</div>`;
    list.querySelector("[data-retry]")?.addEventListener("click", () => load(true));
    more.hidden = true;
    count.textContent = "";
    return;
  }
  if (skeleton) {
    list.innerHTML = skeletonLines(6);
    more.hidden = true;
    count.textContent = "";
    return;
  }
  if (!S.items.length) {
    const filtered = S.q || S.grade;
    list.innerHTML = emptyState(
      filtered
        ? { iconName: "search", title: "No matching students", text: "Try a different name, ID, number or class. Search matches the text anywhere in the name, ID, parent name, phone or class, in any case." }
        : S.tab === "archived"
          ? { iconName: "archive", title: "No archived students", text: "Students you archive appear here and can be restored at any time." }
          : {
              iconName: "users",
              title: "No students yet",
              text: "Add your first student, or import a whole class from a CSV file.",
              actionHtml: `<div class="flex gap-2 justify-center flex-wrap"><button class="btn btn-primary" data-add>${icon("plus", "w-4 h-4")} Add student</button><a class="btn btn-ghost" href="#/import">${icon("upload", "w-4 h-4")} Import CSV</a></div>`,
            }
    );
    list.querySelector("[data-add]")?.addEventListener("click", addStudent);
    more.hidden = true;
    count.textContent = "";
    return;
  }

  list.innerHTML =
    `<div class="srow srow-head"><div>Student</div><div class="hidden md:block">Class</div><div class="hidden md:block">WhatsApp</div><div style="text-align:right">Balance</div><div></div></div>` +
    S.items.map(rowHtml).join("");
  count.textContent = S.hasMore
    ? `Showing ${S.items.length} of ${S.matches.length} students`
    : `Showing ${S.items.length}${S.hasMore ? "+" : ""} student${S.items.length === 1 ? "" : "s"}`;
  more.hidden = !S.hasMore;
  setBusy(more.querySelector("button"), false);
}

async function load(reset) {
  if (!S) return;
  const my = ++S.seq;
  if (reset) {
    S.items = [];
    S.matches = [];
    S.visible = APP.pageSize;
    S.hasMore = false;
    paint({ skeleton: true });
  } else {
    setBusy(S.root.querySelector("#stu-more button"), true, "Loading…");
  }
  try {
    if (!S.all) {
      const all = await fetchAll(S.tab, my);
      if (!all || !S || my !== S.seq) return;
      S.all = all;
    }
    if (!reset) S.visible += APP.pageSize;
    S.matches = S.all.filter((s) => matches(s, clean(S.q), S.grade));
    S.items = S.matches.slice(0, S.visible);
    S.hasMore = S.matches.length > S.items.length;
    paint();
    staggerIn(S.root);
  } catch (e) {
    if (!S || my !== S.seq) return;
    console.error(e);
    if (reset) paint({ error: friendlyError(e) });
    else {
      setBusy(S.root.querySelector("#stu-more button"), false);
      toast(friendlyError(e), "error");
    }
  }
}

function addStudent() {
  openStudentForm({ onSaved: () => load(true) });
}

export async function render(root, ctx) {
  S = {
    root, ctx, seq: 0,
    tab: ctx.params.get("tab") === "archived" ? "archived" : "active",
    q: "", grade: "", items: [], matches: [], all: null, visible: APP.pageSize, hasMore: false,
  };

  root.innerHTML = `
    <div class="flex items-end justify-between gap-3 flex-wrap" style="margin-bottom:1.1rem">
      <div>
        <h1 class="page-title">Students</h1>
        <p class="text-muted" style="font-size:.85rem" id="stu-count"></p>
      </div>
      <div class="flex gap-2 flex-wrap justify-end">
        <button class="btn btn-ghost" id="stu-pins">${icon("key", "w-4 h-4")} <span class="hidden sm:inline">Create PINs for all</span><span class="sm:hidden">PINs</span></button>
        <a class="btn btn-ghost" href="#/import">${icon("upload", "w-4 h-4")} <span class="hidden sm:inline">Import CSV</span><span class="sm:hidden">Import</span></a>
        <button class="btn btn-primary" id="stu-add">${icon("plus", "w-4 h-4")} Add student</button>
      </div>
    </div>

    <div class="card">
      <div class="flex flex-col md:flex-row md:items-center gap-3" style="padding:1rem;border-bottom:1px solid var(--line)">
        <div class="tabs" role="tablist" aria-label="Student status">
          <button class="tab" role="tab" data-tab="active" aria-selected="${S.tab === "active"}">Active</button>
          <button class="tab" role="tab" data-tab="archived" aria-selected="${S.tab === "archived"}">Archived</button>
        </div>
        <div class="search-wrap" style="flex:1">
          ${icon("search", "w-4 h-4")}
          <input id="stu-search" class="input" type="search" placeholder="Search name, ID, phone or class…" autocomplete="off" aria-label="Search students by name, ID, parent name, phone or class" />
        </div>
        <div style="width:100%;max-width:11rem" class="md:w-44">
          <input id="stu-grade" class="input" list="grade-filter-options" placeholder="Class filter" autocomplete="off" aria-label="Filter by class" />
          <datalist id="grade-filter-options">${APP.grades.map((g) => `<option value="${esc(g)}"></option>`).join("")}</datalist>
        </div>
      </div>
      <div id="stu-list" aria-live="polite"></div>
      <div id="stu-more" hidden style="padding:1rem;text-align:center;border-top:1px solid var(--line)">
        <button class="btn btn-ghost" type="button">Load more</button>
      </div>
    </div>`;

  root.querySelector("#stu-add").addEventListener("click", addStudent);
  root.querySelector("#stu-pins").addEventListener("click", (e) => createPinsForAll(e.currentTarget));

  root.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      if (S.tab === b.dataset.tab) return;
      S.all = null;
      S.tab = b.dataset.tab;
      root.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
      load(true);
    })
  );

  const onSearch = debounce((val) => {
    if (!S || S.q === val) return;
    S.q = val;
    load(true);
  }, 350);
  root.querySelector("#stu-search").addEventListener("input", (e) => onSearch(e.target.value));

  const onGrade = debounce((val) => {
    const g = clean(val);
    if (!S || S.grade === g) return;
    S.grade = g;
    load(true);
  }, 450);
  root.querySelector("#stu-grade").addEventListener("input", (e) => onGrade(e.target.value));

  root.querySelector("#stu-more button").addEventListener("click", () => load(false));

  const list = root.querySelector("#stu-list");
  list.addEventListener("click", async (e) => {
    const row = e.target.closest(".srow[data-id]");
    if (!row) return;
    const item = S.items.find((x) => x.id === row.dataset.id);
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) {
      location.hash = `#/student/${row.dataset.id}`;
      return;
    }
    e.stopPropagation();
    if (!item) return;
    if (act === "pin") {
      openPinDialog({
        student: item,
        onSaved: (pin) => {
          item.pin = pin;
          paint();
        },
      });
    } else if (act === "edit") {
      openStudentForm({
        student: item,
        onSaved: (u) => {
          Object.assign(item, u);
          paint();
        },
      });
    } else if (act === "archive" || act === "restore") {
      const done = act === "archive" ? await archiveStudent(item) : await restoreStudent(item);
      if (done && S) {
        S.all = S.all ? S.all.filter((x) => x.id !== item.id) : null;
        S.matches = S.matches.filter((x) => x.id !== item.id);
        S.items = S.items.filter((x) => x.id !== item.id);
        S.hasMore = S.matches.length > S.items.length;
        paint();
      }
    }
  });
  list.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches(".srow[data-id]")) {
      e.preventDefault();
      location.hash = `#/student/${e.target.dataset.id}`;
    }
  });

  await load(true);

  if (ctx.params.get("add") && ctx.alive()) {
    history.replaceState(null, "", "#/students"); // don't re-open on refresh
    addStudent();
  }
}
