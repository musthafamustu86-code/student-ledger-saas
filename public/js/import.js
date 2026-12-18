// CSV import: one page, three kinds of files.
//   * Bulk students — new students (name, class, parent_name, parent_whatsapp, notes)
//   * Bulk add      — money added to students (student_id, student_name, amount, note)
//   * Bulk deduct   — money deducted from students (student_id, student_name, amount, reason)
// The header row chooses the kind: an "amount" column means money. An extra
// "reason" column means deduction; no "reason" column means addition.
// No "amount" column means new students.
// Choose file -> every row is checked and previewed -> bad rows are flagged and
// skipped -> valid rows are saved. Nothing is saved until the admin confirms.
import {
  db, collection, doc, getDoc, getDocs, query, orderBy, limit, startAfter,
  runTransaction, serverTimestamp, increment,
} from "./firebase.js";
import { esc, normalizePhone, formatPhone, downloadFile, toCSV, formatNumber, formatINR } from "./utils.js";
import { icon, toast, confirmDialog, setBusy, friendlyError } from "./ui.js";
import { state } from "./state.js";
import { addTransaction } from "./ledger.js";
import {
  CODE_RE, formatCode, codeNumber, normalizeCode, loadAllStudents, assignMissingCodes,
} from "./students.js";

const BATCH_SIZE = 200; // students per commit (Firestore allows 500 writes per batch)
const MAX_ROWS = 2000;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_AMOUNT = 10000000; // ₹1 crore per entry, same as manual entry and the rules

const STUDENT_SAMPLE = [
  ["name", "class", "parent_name", "parent_whatsapp", "notes"],
  ["Aarav Sharma", "5", "Rohit Sharma", "98765 43210", "Needs bus pass"],
  ["Diya Patel", "7-B", "Meena Patel", "09123456780", ""],
  ["Mohammed Faiz", "10", "Imran Khan", "+91-99887-76655", "Scholarship student"],
];

const ADD_SAMPLE = [
  ["student_id", "student_name", "amount", "note"],
  ["SA-001", "Aarav Sharma", "500", "Term 2 pocket money"],
  ["SA-002", "Diya Patel", "1000", ""],
  ["SA-003", "Mohammed Faiz", "250", "Bus fee balance"],
];

const DEDUCT_SAMPLE = [
  ["student_id", "student_name", "amount", "reason"],
  ["SA-001", "Aarav Sharma", "120", "Uniform"],
  ["SA-002", "Diya Patel", "80", "Stationery items"],
  ["SA-003", "Mohammed Faiz", "200", "Study tour advance"],
];

const SAMPLES = {
  students: { file: "students-sample.csv", rows: STUDENT_SAMPLE },
  add: { file: "bulk-add-sample.csv", rows: ADD_SAMPLE },
  deduct: { file: "bulk-deduct-sample.csv", rows: DEDUCT_SAMPLE },
};

// Accepted header spellings -> internal field
const ALIASES = {
  name: ["name", "student", "studentname", "student name", "student_name", "full name", "fullname"],
  code: ["student_id", "student id", "student code", "student_code", "id", "code", "student id no", "student no"],
  grade: ["class", "grade", "class/grade", "class_grade", "std", "standard", "classgrade"],
  parentName: ["parent_name", "parent name", "parent", "parentname", "guardian", "father name", "mother name"],
  phone: ["parent_whatsapp", "parent whatsapp", "whatsapp", "phone", "mobile", "parent phone", "contact", "whatsapp number", "parent_whatsapp_number", "parent whatsapp number"],
  notes: ["notes", "note", "remarks", "remark"],
  amount: ["amount", "amt", "amount (inr)", "amount inr", "amount (rs)", "rupees", "rs"],
  reason: ["reason", "deduction reason", "deduct reason", "withdraw reason", "withdrawal reason"],
  note: ["note", "notes", "remark", "remarks"],
};

const norm = (h) => String(h || "").toLowerCase().replace(/﻿/g, "").replace(/\s+/g, " ").trim();
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function mapHeaders(fields) {
  const map = {};
  for (const f of fields) {
    const n = norm(f);
    for (const [key, list] of Object.entries(ALIASES)) {
      if (!map[key] && list.includes(n)) map[key] = f;
    }
  }
  return map;
}

// ---- Bulk students -------------------------------------------------------------------
function parseRows(rows, map) {
  const seen = new Set();
  return rows.map((r, i) => {
    const name = clean(r[map.name]);
    const grade = clean(r[map.grade]);
    const parentName = clean(r[map.parentName]);
    const notes = String(r[map.notes] ?? "").trim();
    const ph = normalizePhone(r[map.phone]);
    const errors = [];
    if (!name) errors.push("Name is missing");
    if (name.length > 120) errors.push("Name is too long");
    if (!ph.valid) errors.push(ph.error);
    if (notes.length > 1000) errors.push("Notes are too long");
    if (grade.length > 40) errors.push("Class is too long");
    if (parentName.length > 120) errors.push("Parent name is too long");

    const key = name.toLowerCase() + "|" + ph.value;
    if (!errors.length) {
      if (seen.has(key)) errors.push("Duplicate of an earlier row in this file");
      else seen.add(key);
    }
    return { line: i + 2, name, grade, parentName, phone: ph.value, notes, errors };
  });
}

// ---- Bulk add / bulk deduct ------------------------------------------------------------
function parseImportAmount(raw) {
  const s = String(raw ?? "").replace(/[,\s₹]/g, "");
  if (!s) return { err: "Amount is missing" };
  if (!/^\d+$/.test(s)) return { err: "Amount must be whole rupees only (no decimals or symbols)" };
  const n = Number(s);
  if (n <= 0) return { err: "Amount must be greater than zero" };
  if (n > MAX_AMOUNT) return { err: `Amount is too large (maximum ${formatINR(MAX_AMOUNT)} per entry)` };
  return { n };
}

function parseMoneyRows(rows, map, kind, byCode) {
  const isDeduct = kind === "deduct";
  const running = new Map(); // studentId -> balance after the valid rows above it
  return rows.map((r, i) => {
    const rawCode = clean(r[map.code]);
    const code = normalizeCode(rawCode);
    const name = clean(r[map.name]);
    const grade = clean(r[map.grade]);
    const amt = parseImportAmount(r[map.amount]);
    const reason = isDeduct ? clean(r[map.reason]) : "";
    const note = isDeduct ? "" : String(r[map.note] ?? "").replace(/\s+/g, " ").trim();
    const errors = [];

    let student = null;
    if (!rawCode) errors.push("Student ID is missing");
    else if (!code) errors.push(`Student ID "${rawCode}" is not valid (example: SA-001)`);
    else {
      student = byCode.get(code) || null;
      if (!student) errors.push(`No student with ID ${code}`);
    }
    if (student) {
      if (student.archived) errors.push("Student is archived. Restore the student first");
      if (!name) errors.push("Student name is missing");
      else if (clean(student.name).toLowerCase() !== name.toLowerCase()) {
        errors.push(`Name does not match ${code} (in the app: ${student.name})`);
      }
    } else if (!name) errors.push("Student name is missing");

    if (amt.err) errors.push(amt.err);
    if (isDeduct) {
      if (!reason) errors.push("Reason is missing");
      else if (reason.length < 3) errors.push("Reason is too short (at least 3 characters)");
      else if (reason.length > 300) errors.push("Reason is too long (maximum 300 characters)");
    } else if (note.length > 300) errors.push("Note is too long (maximum 300 characters)");

    let balanceAfter = null;
    if (!errors.length && student) {
      if (!running.has(student.id)) running.set(student.id, Number(student.balance) || 0);
      const cur = running.get(student.id);
      if (isDeduct && amt.n > cur) {
        errors.push(`Not enough balance. Available: ${formatINR(cur)}`);
      } else {
        balanceAfter = isDeduct ? cur - amt.n : cur + amt.n;
        running.set(student.id, balanceAfter);
      }
    }

    return {
      line: i + 2, rawCode, code, name, grade,
      amount: amt.n || 0, reason, note,
      student, balanceAfter, errors,
    };
  });
}

let onDocClick = null;

export function cleanup() {
  if (onDocClick) document.removeEventListener("click", onDocClick);
  onDocClick = null;
}

// Sample CSV rows use the real students: every student with name and ID.
// The deduction sample also has the reason column.
async function downloadSample(kind) {
  const file = SAMPLES[kind].file;
  let all = [];
  try {
    all = await loadAllStudents();
  } catch (e) {
    console.error(e);
  }
  const byCode = (a, b) => String(a.code || "").localeCompare(String(b.code || ""));
  all = all.slice().sort(byCode);
  const phone = (p) => String(p || "").replace(/^\+?91/, "").replace(/\D/g, "");
  let rows;
  if (kind === "students") {
    rows = [
      ["student_id", "name", "class", "parent_name", "parent_whatsapp", "notes"],
      ...all.map((s) => [s.code || "", s.name || "", s.grade || "", s.parentName || "", phone(s.phone), s.notes || ""]),
    ];
  } else if (kind === "add") {
    rows = [
      ["student_id", "student_name", "amount", "note"],
      ...all.filter((s) => !s.archived).map((s) => [s.code || "", s.name || "", "100", "Sample addition"]),
    ];
  } else {
    rows = [
      ["student_id", "student_name", "amount", "reason"],
      ...all.filter((s) => !s.archived).map((s) => [s.code || "", s.name || "", "50", "Sample deduction"]),
    ];
  }
  downloadFile(file, toCSV(rows));
}

export async function render(root, ctx) {
  let rows = [];
  let kind = "students"; // students | add | deduct
  let uploading = false;

  root.innerHTML = `
    <div class="flex items-end justify-between gap-3 flex-wrap" style="margin-bottom:1.1rem">
      <div>
        <h1 class="page-title">Import</h1>
        <p class="text-muted" style="font-size:.85rem">Bulk import new students, add money, or deduct money from a CSV file. Nothing is saved until you confirm.</p>
      </div>
      <div style="position:relative">
        <button class="btn btn-ghost" id="sample" aria-haspopup="true" aria-expanded="false">${icon("download", "w-4 h-4")} Sample CSV</button>
        <div id="sample-menu" hidden class="card" style="position:absolute;right:0;top:calc(100% + .4rem);z-index:30;min-width:15rem;padding:.4rem;box-shadow:0 12px 30px rgba(0,0,0,.18)">
          <button type="button" class="btn btn-ghost" data-sample="students" style="width:100%;justify-content:flex-start">${icon("users", "w-4 h-4")} Bulk student import</button>
          <button type="button" class="btn btn-ghost" data-sample="add" style="width:100%;justify-content:flex-start">${icon("down", "w-4 h-4")} Bulk adding (deposit)</button>
          <button type="button" class="btn btn-ghost" data-sample="deduct" style="width:100%;justify-content:flex-start">${icon("up", "w-4 h-4")} Bulk deduction (withdraw)</button>
        </div>
      </div>
    </div>

    <div class="card card-pad" id="id-card" hidden style="margin-bottom:1rem"></div>

    <div class="card card-pad" id="step-pick" data-reveal>
      <div class="dropzone" id="drop" tabindex="0" role="button" aria-label="Choose a CSV file">
        <div class="empty-icon" style="margin-bottom:.8rem">${icon("upload", "w-6 h-6")}</div>
        <div class="font-display" style="font-size:1.1rem;font-weight:600">Drop a CSV file here, or click to browse</div>
        <p class="text-muted" style="font-size:.84rem;margin-top:.3rem">The header row tells the app what the file does · max ${formatNumber(MAX_ROWS)} rows</p>
        <input type="file" id="file" accept=".csv,text/csv" hidden />
      </div>
      <div class="grid gap-3 sm:grid-cols-3" style="margin-top:1rem">
        <div class="card" style="padding:.85rem 1rem;box-shadow:none">
          <div class="font-medium" style="font-size:.92rem">${icon("users", "w-4 h-4")} Bulk students</div>
          <div class="text-muted money" style="font-size:.8rem;margin-top:.3rem">name, class, parent_name, parent_whatsapp, notes</div>
        </div>
        <div class="card" style="padding:.85rem 1rem;box-shadow:none">
          <div class="font-medium" style="font-size:.92rem">${icon("down", "w-4 h-4")} Bulk adding</div>
          <div class="text-muted money" style="font-size:.8rem;margin-top:.3rem">student_id, student_name, amount, note</div>
        </div>
        <div class="card" style="padding:.85rem 1rem;box-shadow:none">
          <div class="font-medium" style="font-size:.92rem">${icon("up", "w-4 h-4")} Bulk deduction</div>
          <div class="text-muted money" style="font-size:.8rem;margin-top:.3rem">student_id, student_name, amount, reason</div>
        </div>
      </div>
      <ul class="text-muted" style="font-size:.82rem;margin-top:1rem;padding-left:1.1rem;list-style:disc;line-height:1.7">
        <li>The header row chooses the import: an <b>amount</b> column means money. An extra <b>reason</b> column means deduction. No <b>amount</b> column means new students.</li>
        <li>Money rows find the student by <b>student_id</b> (like SA-001). The <b>student_name</b> must match that ID.</li>
        <li>Deductions need a reason (3 to 300 characters) and can't be more than the student's balance. Amounts are whole rupees only.</li>
        <li>Red rows have problems and are skipped. Good rows in the same file are still imported.</li>
        <li>Money entries get today's date and the time of import. They can't be edited or deleted later.</li>
        <li>New students get the next free ID (SA-001, SA-002 …) automatically.</li>
        <li>Phone numbers are cleaned automatically: spaces, dashes and a leading 0 are removed and <b>+91</b> is added.</li>
      </ul>
    </div>

    <div id="step-preview" hidden></div>`;

  const $ = (s) => root.querySelector(s);

  // ---- Sample CSV menu ----------------------------------------------------------------
  const sampleBtn = $("#sample");
  const sampleMenu = $("#sample-menu");
  const closeMenu = () => { sampleMenu.hidden = true; sampleBtn.setAttribute("aria-expanded", "false"); };
  sampleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = sampleMenu.hidden;
    sampleMenu.hidden = !open;
    sampleBtn.setAttribute("aria-expanded", String(open));
  });
  sampleMenu.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sample]");
    if (!b) return;
    downloadSample(b.dataset.sample);
    closeMenu();
  });
  onDocClick = () => closeMenu();
  document.addEventListener("click", onDocClick);

  // ---- One-time student IDs card ------------------------------------------------------
  async function refreshIdCard() {
    const card = $("#id-card");
    if (!card) return;
    let all;
    try {
      all = await loadAllStudents();
    } catch (e) {
      console.error(e);
      card.hidden = true;
      return;
    }
    if (!ctx.alive()) return;
    const missing = all.filter((s) => !CODE_RE.test(String(s.code ?? "")));
    if (!missing.length) { card.hidden = true; return; }
    card.hidden = false;
    card.innerHTML = `
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div class="font-display" style="font-size:1.05rem;font-weight:600">Student IDs</div>
          <p class="text-muted" style="font-size:.84rem;margin-top:.2rem">${formatNumber(missing.length)} student${missing.length === 1 ? " has" : "s have"} no ID yet. Create IDs gives each one a code like SA-001, in A to Z name order. Money imports use these IDs.</p>
        </div>
        <button class="btn btn-primary" id="make-ids">${icon("key", "w-4 h-4")} Create IDs</button>
      </div>`;
    $("#make-ids").addEventListener("click", (e) => createIds(e.currentTarget));
  }

  async function createIds(btn) {
    let all;
    try {
      all = await loadAllStudents();
    } catch (e) {
      console.error(e);
      return toast(friendlyError(e), "error");
    }
    if (!ctx.alive()) return;
    const missing = all
      .filter((s) => !CODE_RE.test(String(s.code ?? "")))
      .sort((a, b) => String(a.nameLower || a.name || "").localeCompare(String(b.nameLower || b.name || "")));
    if (!missing.length) return refreshIdCard();
    let start = all.reduce((m, s) => Math.max(m, codeNumber(s.code)), 0);
    try {
      const mSnap = await getDoc(doc(db, "meta", "summary"));
      if (mSnap.exists()) start = Math.max(start, Number(mSnap.data().studentSeq) || 0);
    } catch (e) { console.error(e); }
    if (!ctx.alive()) return;
    const list = missing.slice(0, 8).map((s, i) => `<div>${esc(formatCode(start + i + 1))} &rarr; ${esc(s.name)}</div>`).join("");
    const ok = await confirmDialog({
      title: `Create ${formatNumber(missing.length)} student ID${missing.length === 1 ? "" : "s"}?`,
      message: `
        <div>Each student without an ID gets the next free code, in A to Z name order:</div>
        <div class="money" style="margin:.6rem 0;line-height:1.7">${list}${missing.length > 8 ? `<div class="text-muted">… and ${formatNumber(missing.length - 8)} more</div>` : ""}</div>
        <div class="notice" style="margin-top:.6rem">An ID is set once and never changes, even if the name is edited later.</div>`,
      confirmText: "Create IDs",
    });
    if (!ok) return;
    setBusy(btn, true, "Creating…");
    try {
      const n = await assignMissingCodes();
      toast(n ? `${formatNumber(n)} student ID${n === 1 ? "" : "s"} created.` : "Every student already has an ID.", "success");
      refreshIdCard();
    } catch (e) {
      console.error(e);
      setBusy(btn, false);
      toast(friendlyError(e), "error");
    }
  }

  // ---- File picker --------------------------------------------------------------------
  const drop = $("#drop");
  const input = $("#file");
  drop.addEventListener("click", () => input.click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("drag"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("drag"); }));
  drop.addEventListener("drop", (e) => { const f = e.dataTransfer?.files?.[0]; if (f) handleFile(f); });
  input.addEventListener("change", () => { if (input.files[0]) handleFile(input.files[0]); input.value = ""; });

  function handleFile(file) {
    if (typeof Papa === "undefined") return toast("The CSV library failed to load. Check your connection and reload.", "error");
    if (!/\.csv$/i.test(file.name) && file.type !== "text/csv") return toast("Please choose a .csv file.", "error");
    if (file.size > MAX_FILE) return toast("That file is too large (limit 2 MB).", "error");

    Papa.parse(file, {
      header: true,
      skipEmptyLines: "greedy",
      complete: async (res) => {
        if (!ctx.alive()) return;
        const map = mapHeaders(res.meta.fields || []);
        if (!res.data.length) return toast("The file has no data rows.", "error");
        if (res.data.length > MAX_ROWS) return toast(`Too many rows (${formatNumber(res.data.length)}). Split the file into parts of ${formatNumber(MAX_ROWS)} or fewer.`, "error");

        if (map.amount) {
          // Money file: "reason" column = deduction, otherwise addition.
          kind = map.reason ? "deduct" : "add";
          const missingCols = ["code", "name"].filter((k) => !map[k]).map((k) => (k === "code" ? "student_id" : "student_name"));
          if (missingCols.length) {
            return toast(`Missing column: ${missingCols.join(", ")}. Download the sample CSV for the right format.`, "error");
          }
          let students;
          try {
            students = await loadAllStudents();
          } catch (e) {
            console.error(e);
            return toast(friendlyError(e), "error");
          }
          if (!ctx.alive()) return;
          const byCode = new Map();
          students.forEach((s) => { if (CODE_RE.test(String(s.code ?? ""))) byCode.set(s.code, s); });
          rows = parseMoneyRows(res.data, map, kind, byCode);
        } else {
          // New students file
          kind = "students";
          const missing = ["name", "phone"].filter((k) => !map[k]);
          if (missing.length) {
            return toast(`Missing column: ${missing.map((m) => (m === "phone" ? "parent_whatsapp" : m)).join(", ")}. Download the sample CSV for the right format.`, "error");
          }
          rows = parseRows(res.data, map);
        }
        showPreview(file.name);
      },
      error: (err) => toast("Could not read the file: " + err.message, "error"),
    });
  }

  // ---- Preview -------------------------------------------------------------------------
  function showPreview(fileName) {
    const good = rows.filter((r) => !r.errors.length);
    const bad = rows.length - good.length;
    const isMoney = kind !== "students";
    const isDeduct = kind === "deduct";
    const kindLabel = kind === "students" ? "New students" : isDeduct ? "Bulk deduction" : "Bulk adding";
    const goLabel = kind === "students"
      ? `Import ${formatNumber(good.length)} student${good.length === 1 ? "" : "s"}`
      : `${isDeduct ? "Deduct" : "Add"} ${formatNumber(good.length)} entr${good.length === 1 ? "y" : "ies"}`;

    $("#step-pick").hidden = true;
    const box = $("#step-preview");
    box.hidden = false;

    const studentsTable = `
      <table class="tbl">
        <thead><tr><th>Row</th><th>Name</th><th>Class</th><th>Parent</th><th>WhatsApp</th><th>Notes</th><th>Status</th></tr></thead>
        <tbody>
          ${rows.slice(0, 300).map((r) => `
            <tr class="${r.errors.length ? "bad" : ""}">
              <td class="money text-muted">${r.line}</td>
              <td>${esc(r.name) || "<span class='text-muted'>—</span>"}</td>
              <td>${esc(r.grade) || "—"}</td>
              <td>${esc(r.parentName) || "—"}</td>
              <td class="money">${esc(r.errors.length && !r.phone ? "—" : formatPhone(r.phone))}</td>
              <td style="max-width:14rem;word-break:break-word">${esc(r.notes) || "—"}</td>
              <td>${r.errors.length ? `<span class="text-neg" style="font-size:.8rem">${esc(r.errors.join("; "))}</span>` : `<span class="badge badge-pos">OK</span>`}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;

    const moneyTable = `
      <table class="tbl">
        <thead><tr><th>Row</th><th>Student ID</th><th>Student</th><th style="text-align:right">Amount</th><th>${isDeduct ? "Reason" : "Note"}</th><th style="text-align:right">Balance after</th><th>Status</th></tr></thead>
        <tbody>
          ${rows.slice(0, 300).map((r) => `
            <tr class="${r.errors.length ? "bad" : ""}">
              <td class="money text-muted">${r.line}</td>
              <td class="money">${esc(r.code || r.rawCode || "—") || "—"}</td>
              <td>${esc(r.student?.name || r.name) || "<span class='text-muted'>—</span>"}</td>
              <td class="money ${r.amount ? (isDeduct ? "text-neg" : "text-pos") : ""}" style="text-align:right;white-space:nowrap">${r.amount ? `${isDeduct ? "−" : "+"}${formatINR(r.amount)}` : "—"}</td>
              <td style="max-width:14rem;word-break:break-word">${esc(isDeduct ? r.reason : r.note) || "—"}</td>
              <td class="money" style="text-align:right;white-space:nowrap">${r.balanceAfter == null ? "—" : formatINR(r.balanceAfter)}</td>
              <td>${r.errors.length ? `<span class="text-neg" style="font-size:.8rem">${esc(r.errors.join("; "))}</span>` : `<span class="badge badge-pos">OK</span>`}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;

    box.innerHTML = `
      <div class="card" data-reveal>
        <div class="flex items-center justify-between gap-3 flex-wrap" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
          <div>
            <h2 class="font-display" style="font-size:1.2rem;font-weight:600">${kindLabel} · ${esc(fileName)}</h2>
            <div class="flex gap-2 flex-wrap" style="margin-top:.4rem">
              <span class="badge badge-muted">${formatNumber(rows.length)} rows</span>
              <span class="badge badge-pos">${formatNumber(good.length)} ready</span>
              ${bad ? `<span class="badge badge-neg">${formatNumber(bad)} will be skipped</span>` : ""}
              ${isMoney ? `<span class="badge badge-muted">${isDeduct ? "Reason column found → deduction" : "No reason column → addition"}</span>` : `<span class="badge badge-muted">New students get the next free IDs</span>`}
            </div>
          </div>
          <div class="flex gap-2">
            <button class="btn btn-ghost" id="again">Choose another file</button>
            <button class="btn ${isDeduct ? "btn-neg-solid" : "btn-primary"}" id="go" ${good.length ? "" : "disabled"}>${goLabel}</button>
          </div>
        </div>
        ${bad ? `<div class="notice notice-neg" style="margin:1rem 1.25rem 0">${icon("alert", "w-4 h-4")} Red rows have problems and won't be imported. Fix them in your file and import them separately, or continue with the valid rows.</div>` : ""}
        <div class="scroll-x" style="padding:.5rem 0 0">
          ${isMoney ? moneyTable : studentsTable}
        </div>
        ${rows.length > 300 ? `<p class="text-muted" style="padding:.8rem 1.25rem;font-size:.8rem">Showing the first 300 rows. All ${formatNumber(rows.length)} rows are checked and valid ones will be imported.</p>` : ""}
        <div id="progress" hidden style="padding:1rem 1.25rem">
          <div class="progress"><div id="bar"></div></div>
          <p class="text-muted" id="ptext" style="font-size:.82rem;margin-top:.5rem"></p>
        </div>
      </div>`;

    $("#again").addEventListener("click", () => {
      if (uploading) return;
      rows = [];
      box.hidden = true;
      $("#step-pick").hidden = false;
    });
    $("#go").addEventListener("click", () => startImport(good));
  }

  // ---- Import ------------------------------------------------------------------------
  async function startImport(good) {
    if (uploading || !good.length) return;
    if (kind === "students") return startStudentImport(good);
    return startMoneyImport(good);
  }

  async function startStudentImport(good) {
    const ok = await confirmDialog({
      title: `Import ${formatNumber(good.length)} students?`,
      message: `They will be added to the shared student list with a ₹0 balance. Each one gets the next free student ID (SA-001, SA-002 …).${rows.length - good.length ? ` ${formatNumber(rows.length - good.length)} invalid row(s) will be skipped.` : ""}`,
      confirmText: "Import now",
    });
    if (!ok) return;

    uploading = true;
    const btn = $("#go");
    setBusy(btn, true, "Importing…");
    $("#again").disabled = true;
    $("#progress").hidden = false;
    const bar = $("#bar");
    const ptext = $("#ptext");
    const mRef = doc(db, "meta", "summary");

    let done = 0;
    try {
      for (let i = 0; i < good.length; i += BATCH_SIZE) {
        const chunk = good.slice(i, i + BATCH_SIZE);
        const refs = chunk.map(() => doc(collection(db, "students")));
        await runTransaction(db, async (t) => {
          const snap = await t.get(mRef);
          if (!snap.exists()) throw new Error("The dashboard summary is missing. Reload the page and try again.");
          const seq = Number(snap.data().studentSeq) || 0;
          refs.forEach((ref, j) => {
            const r = chunk[j];
            t.set(ref, {
              name: r.name,
              nameLower: r.name.toLowerCase(),
              grade: r.grade,
              parentName: r.parentName,
              phone: r.phone,
              notes: r.notes,
              code: formatCode(seq + 1 + j),
              archived: false,
              balance: 0,
              totalDeposits: 0,
              totalWithdrawals: 0,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
              createdBy: state.user.uid,
            });
          });
          t.update(mRef, { studentSeq: seq + chunk.length, totalStudents: increment(chunk.length), updatedAt: serverTimestamp() });
        });
        done += chunk.length;
        if (ctx.alive()) {
          bar.style.width = Math.round((done / good.length) * 100) + "%";
          ptext.textContent = `Imported ${formatNumber(done)} of ${formatNumber(good.length)}…`;
        }
      }
      toast(`Imported ${formatNumber(done)} students.`, "success");
      location.hash = "#/students";
    } catch (e) {
      console.error(e);
      uploading = false;
      setBusy(btn, false);
      $("#again").disabled = false;
      if (ctx.alive()) {
        ptext.innerHTML = `<span class="text-neg">Stopped after ${formatNumber(done)} of ${formatNumber(good.length)} students. ${esc(friendlyError(e))}</span><br>The ${formatNumber(done)} already saved are safe. Re-importing this same file would duplicate them, so remove those rows first.`;
      }
      toast("Import stopped. See the message under the table.", "error");
    }
  }

  async function startMoneyImport(good) {
    const isDeduct = kind === "deduct";
    const total = good.reduce((s, r) => s + r.amount, 0);
    const skipped = rows.length - good.length;
    const ok = await confirmDialog({
      title: isDeduct ? `Deduct ${formatINR(total)} from students?` : `Add ${formatINR(total)} to students?`,
      message: `
        <div><b>${formatNumber(good.length)}</b> entr${good.length === 1 ? "y" : "ies"} · total <b class="money" style="color:var(--text)">${formatINR(total)}</b>${skipped ? ` · ${formatNumber(skipped)} invalid row(s) skipped` : ""}</div>
        <div style="margin-top:.4rem">Each entry gets today's date and the time of import.</div>
        ${isDeduct ? `<div style="margin-top:.35rem">Each deduction takes money out of the student's balance.</div>` : ""}
        <div class="notice notice-warn" style="margin-top:.8rem">These entries are permanent. They can't be edited or deleted later.</div>`,
      confirmText: isDeduct ? "Yes, deduct now" : "Yes, add now",
      tone: isDeduct ? "danger" : "pos",
    });
    if (!ok) return;

    uploading = true;
    const btn = $("#go");
    setBusy(btn, true, "Importing…");
    $("#again").disabled = true;
    $("#progress").hidden = false;
    const bar = $("#bar");
    const ptext = $("#ptext");
    const type = isDeduct ? "withdraw" : "deposit";
    const verb = isDeduct ? "Deducted" : "Added";

    let done = 0;
    try {
      for (const r of good) {
        await addTransaction(r.student.id, { type, amount: r.amount, note: r.note, reason: r.reason });
        done++;
        if (ctx.alive()) {
          bar.style.width = Math.round((done / good.length) * 100) + "%";
          ptext.textContent = `${verb} ${formatNumber(done)} of ${formatNumber(good.length)} (${r.code} · ${r.student.name})…`;
        }
      }
      toast(`${verb} ${formatNumber(done)} entr${done === 1 ? "y" : "ies"}.`, "success");
      location.hash = "#/dashboard";
    } catch (e) {
      console.error(e);
      uploading = false;
      setBusy(btn, false);
      $("#again").disabled = false;
      if (ctx.alive()) {
        ptext.innerHTML = `<span class="text-neg">Stopped after ${formatNumber(done)} of ${formatNumber(good.length)} entries. ${esc(friendlyError(e))}</span><br>The ${formatNumber(done)} entries already saved are permanent and safe. Re-importing this same file would add them twice, so remove those rows first.`;
      }
      toast("Import stopped. See the message under the table.", "error");
    }
  }

  refreshIdCard();
}
