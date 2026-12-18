// Public app configuration.
// The Supabase URL and publishable (anon) key are safe to ship in the browser.
// All data access is protected by Row Level Security and server-side functions.
export const SUPABASE_URL = "https://sghkzbxbbvdofsrncujb.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_ApaJn_TlNG8vkoA_aOO7Iw_LZ4-Tx89";

// Product-level settings. Institution name, logo and classes come from the database.
export const APP = {
  name: "Student Ledger",
  tagline: "Student finance ledger",
  pageSize: 25,
};

// True once real values are present.
export const isConfigured =
  /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL) &&
  !!SUPABASE_ANON_KEY &&
  !SUPABASE_ANON_KEY.includes("PASTE");
