// Authentication + the membership / role check.
// Anyone can sign in, but data is only visible through Row Level Security,
// which needs an active institution membership or platform admin row.
import { supabase, rpc, fail, mapSettings, mapInstitution, mapMember } from "./db.js";
import { state, resetState } from "./state.js";

/** Load the signed-in user's profile, institution, role and access into `state`. */
export async function loadContext() {
  const { data: sess, error: sessErr } = await supabase.auth.getSession();
  if (sessErr) throw fail(sessErr);
  const user = sess?.session?.user;
  if (!user) {
    resetState();
    return null;
  }

  resetState();
  const uid = user.id;
  const email = user.email || "";

  const { data: prof } = await supabase.from("profiles").select("full_name,email").eq("id", uid).maybeSingle();
  const fullName = prof?.full_name || user.user_metadata?.full_name || "";
  state.user = { id: uid, email: prof?.email || email, name: fullName || prof?.email || email };

  // Active membership. Prefer an admin membership when the user has several.
  const { data: rows, error: memErr } = await supabase
    .from("institution_members")
    .select("id,institution_id,role,permissions,status")
    .eq("user_id", uid)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (memErr) throw fail(memErr);
  const memberships = rows || [];
  const mem = memberships.find((m) => m.role === "admin") || memberships[0] || null;

  if (mem) {
    const [instRes, setRes, licRes] = await Promise.all([
      supabase.from("institutions").select("*").eq("id", mem.institution_id).maybeSingle(),
      supabase.from("institution_settings").select("*").eq("institution_id", mem.institution_id).maybeSingle(),
      supabase.from("licences").select("*").eq("institution_id", mem.institution_id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (instRes.error) throw fail(instRes.error);
    state.institution = mapInstitution(instRes.data);
    state.settings = mapSettings(setRes.data);
    state.membership = { id: mem.id, role: mem.role, permissions: mem.permissions || {} };
    state.role = mem.role;
    state.licence = licRes.data || null;

    if (state.institution?.status === "suspended") state.access = "suspended";
    else if (state.institution?.status === "pending") state.access = "pending";
    else if (mem.role === "admin" && state.licence && state.licence.type !== "lifetime" && state.licence.expires_at && new Date(state.licence.expires_at) <= new Date()) state.access = "expired";
    else state.access = "ok";
  }

  // Platform admin check: superadmin_stats() only succeeds for platform admins.
  try {
    await rpc("superadmin_stats");
    state.isSuperAdmin = true;
  } catch (_) {
    state.isSuperAdmin = false;
  }

  return state.user;
}

/** Full reload of the context (after settings change, onboarding, licence change, etc.). */
export async function refreshContext() {
  return loadContext();
}

export function login(email, password) {
  return supabase.auth.signInWithPassword({ email: email.trim(), password });
}

export function signUp(email, password, fullName) {
  return supabase.auth.signUp({
    email: email.trim(),
    password,
    options: { data: { full_name: fullName.trim() } },
  });
}

export function logout() {
  return supabase.auth.signOut();
}

export function resetPassword(email) {
  const redirectTo = location.origin + location.pathname;
  return supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo });
}

export function updatePassword(password) {
  return supabase.auth.updateUser({ password });
}

export function loginErrorMessage(e) {
  const msg = String(e?.message || "");
  const code = String(e?.code || e?.status || "");
  if (/invalid login credentials/i.test(msg)) return "Incorrect email or password.";
  if (/email not confirmed/i.test(msg)) return "Confirm your email first. Check your inbox for the link.";
  if (/rate limit|too many/i.test(msg) || code === "429") return "Too many attempts. Wait a few minutes or reset your password.";
  if (/user already registered/i.test(msg)) return "An account with this email already exists. Sign in instead.";
  if (/password should be at least/i.test(msg)) return "Password is too short (use at least 6 characters).";
  if (/unable to validate email|invalid email/i.test(msg)) return "Enter a valid email address.";
  if (/failed to fetch|network|fetch/i.test(msg)) return "Network problem. Check your connection and try again.";
  if (/user is banned|disabled/i.test(msg)) return "This account has been disabled.";
  return msg || "Could not sign in. Please try again.";
}
