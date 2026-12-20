// Pure helpers: no DOM, no Firebase. Safe to unit-test in Node.

export class AppError extends Error {
  constructor(message) {
    super(message);
    this.name = "AppError";
  }
}

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Escape text before putting it into innerHTML. Use for ALL user-provided values. */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---- Money: ₹ with Indian digit grouping (₹1,25,000) --------------------------
const inr = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const inr2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatINR(n) {
  const v = Number(n) || 0;
  const r = Math.round(Math.abs(v) * 100) / 100;
  const text = Number.isInteger(r) ? inr.format(r) : inr2.format(r);
  return (v < 0 ? "-" : "") + "₹" + text;
}

export function formatNumber(n) {
  return inr.format(Math.round(Number(n) || 0));
}

// ---- Dates (stored as plain strings so they never shift with time zones) ----------
const pad = (n) => String(n).padStart(2, "0");

export function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function timeStr(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "2026-11-16" -> "16 Nov 2026" */
export function fmtDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  if (!m) return s || "";
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** "14:05" -> "2:05 PM" */
export function fmtTime(s) {
  const m = /^(\d{2}):(\d{2})$/.exec(s || "");
  if (!m) return s || "";
  let h = Number(m[1]);
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${m[2]} ${ap}`;
}

// ---- Phone numbers ----------------------------------------------------------------
/**
 * Clean a phone number the way the school needs it:
 *  - removes spaces, dashes, dots and brackets
 *  - removes a leading 0 (09876543210 -> 9876543210)
 *  - adds +91 when it is not present
 *  - flags anything that is not exactly 10 digits
 * Returns { value: "+919876543210" | "", valid: boolean, error: string }
 */
export function normalizePhone(raw) {
  const original = String(raw ?? "").trim();
  if (!original) return { value: "", valid: false, error: "Phone number is missing" };

  const s = original.replace(/[^\d+]/g, "");
  let national;
  if (s.startsWith("+")) {
    const d = s.slice(1).replace(/\D/g, "");
    if (!d.startsWith("91")) {
      return { value: original, valid: false, error: "Only +91 (India) numbers are supported" };
    }
    national = d.slice(2);
  } else {
    let d = s.replace(/\D/g, "");
    if (d.startsWith("0091")) d = d.slice(4);
    else if (d.startsWith("91") && d.length === 12) d = d.slice(2); // 91 + 10 digits
    national = d;
  }
  national = national.replace(/^0+/, ""); // leading 0 / trunk prefix

  if (!/^\d{10}$/.test(national)) {
    return {
      value: national ? "+91" + national : "",
      valid: false,
      error: `Expected 10 digits, found ${national.length}`,
    };
  }
  return { value: "+91" + national, valid: true, error: "" };
}

/** "+919876543210" -> "+91 98765 43210" */
export function formatPhone(p) {
  const m = /^\+91(\d{5})(\d{5})$/.exec(p || "");
  return m ? `+91 ${m[1]} ${m[2]}` : p || "";
}

/** wa.me wants digits only, with country code. */
export function waLink(phone, message) {
  const digits = String(phone || "").replace(/\D/g, "");
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

// ---- Misc -------------------------------------------------------------------------
export function debounce(fn, ms = 300) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() || "").join("") || "?";
}

/** One CSV cell. Quotes when needed and neutralises spreadsheet-formula injection. */
export function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=@\t\r]/.test(s) || /^[+-](?!\d)/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function toCSV(rows) {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

export function downloadFile(filename, content, mime = "text/csv;charset=utf-8") {
  // BOM makes Excel open UTF-8 (₹, names) correctly.
  const blob = new Blob([mime.startsWith("text/csv") ? "﻿" : "", content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function slug(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "report";
}
