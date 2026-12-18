// Supabase client + shared data helpers. This replaces the old firebase.js.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export class DbError extends Error {
  constructor(message, code = "", details = "") {
    super(message);
    this.name = "DbError";
    this.code = String(code || "");
    this.details = details || "";
  }
}

/** Turn a Supabase / PostgREST error into a DbError with the database message. */
export function fail(error) {
  if (!error) return new DbError("Unknown error.");
  return new DbError(error.message || "The request failed.", error.code || error.status || "", error.details || "");
}

/** Call a server-side function (RPC). Throws DbError with the database message. */
export async function rpc(name, args = {}) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw fail(error);
  return data;
}

/**
 * Read every page of a query. `build` must return a fresh Supabase query builder
 * each time it is called (filters and order already applied).
 */
export async function fetchAll(build, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw fail(error);
    out.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return out;
}

export function uuid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---- Row mappers: database snake_case -> app camelCase -----------------------
export function mapStudent(r) {
  if (!r) return null;
  return {
    id: r.id,
    code: r.code || "",
    name: r.name || "",
    nameLower: r.name_lower || String(r.name || "").toLowerCase(),
    grade: r.grade || "",
    parentName: r.parent_name || "",
    phone: r.phone || "",
    notes: r.notes || "",
    pin: r.pin || "",
    archived: !!r.archived,
    balance: Number(r.balance) || 0,
    totalDeposits: Number(r.total_deposits) || 0,
    totalWithdrawals: Number(r.total_withdrawals) || 0,
    createdAt: r.created_at || null,
    updatedAt: r.updated_at || null,
    createdBy: r.created_by || "",
  };
}

export function mapTx(r) {
  if (!r) return null;
  return {
    id: r.id,
    studentId: r.student_id || "",
    type: r.type === "deposit" ? "deposit" : "withdraw",
    amount: Number(r.amount) || 0,
    balanceAfter: Number(r.balance_after) || 0,
    note: r.note || "",
    reason: r.reason || "",
    date: String(r.tx_date || "").slice(0, 10),
    time: String(r.tx_time || "").slice(0, 5),
    createdAt: r.created_at || null,
    createdBy: r.created_by || "",
    createdByEmail: r.created_by_email || "",
    reversalOf: r.reversal_of || null,
  };
}

export function mapSettings(r) {
  if (!r) return null;
  return {
    academicYear: r.academic_year || "",
    classes: Array.isArray(r.classes) ? r.classes : [],
    currency: r.currency || "INR",
    timezone: r.timezone || "Asia/Kolkata",
    reportFooter: r.report_footer || "",
    whatsappTemplate: r.whatsapp_template || "",
    idPrefix: r.id_prefix || "SA",
    logoUrl: r.logo_url || "",
  };
}

export function mapInstitution(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name || "",
    slug: r.slug || "",
    address: r.address || "",
    phone: r.phone || "",
    email: r.email || "",
    instType: r.inst_type || "school",
    status: r.status || "pending",
  };
}

export function mapMember(r) {
  if (!r) return null;
  const p = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles;
  return {
    id: r.id,
    userId: r.user_id,
    role: r.role,
    status: r.status,
    permissions: r.permissions || {},
    name: p?.full_name || "",
    email: p?.email || "",
    createdAt: r.created_at || null,
  };
}
