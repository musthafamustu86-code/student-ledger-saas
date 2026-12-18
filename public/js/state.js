// Tiny shared state: who is signed in, which institution, role and permissions.
// Set by auth.js after the server-side membership check (RLS still protects every read).
export const state = {
  user: null,          // { id, email, name }
  institution: null,   // { id, name, slug, address, phone, email, instType, status }
  settings: null,      // { academicYear, classes, currency, timezone, reportFooter, idPrefix, logoUrl }
  membership: null,    // { id, role, permissions }
  role: null,          // "admin" | "staff" | null
  isSuperAdmin: false,
  access: "ok",        // "ok" | "expired" | "suspended" | "pending"
  licence: null,       // { type, expires_at, max_students, max_staff }
};

/** True when the signed-in user may do this action. The server checks again. */
export function can(permission) {
  if (!state.user) return false;
  if (state.isSuperAdmin) return false; // platform admins do not touch student records
  if (state.role === "admin") return true;
  if (state.role === "staff") return !!(state.membership?.permissions || {})[permission];
  return false;
}

export function resetState() {
  state.user = null;
  state.institution = null;
  state.settings = null;
  state.membership = null;
  state.role = null;
  state.isSuperAdmin = false;
  state.access = "ok";
  state.licence = null;
}
