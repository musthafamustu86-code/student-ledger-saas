// App entry: screens (setup / login / denied / reset / activate / app) and the hash router.
import { APP, isConfigured } from "./config.js";
import { icon, toast, toggleTheme, isDark, friendlyError, errorState } from "./ui.js";
import { esc } from "./utils.js";
import { state, resetState } from "./state.js";
import { supabase } from "./db.js";
import { loadContext, login, signUp, logout, resetPassword, updatePassword, loginErrorMessage } from "./auth.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const SCREENS = ["screen-setup", "screen-login", "screen-denied", "screen-reset", "screen-activate", "app"];

const BOOT_MIN_MS = 450;
const bootStarted = performance.now();
let bootDismissed = false;

function dismissBoot() {
  if (bootDismissed) return;
  bootDismissed = true;
  const boot = document.getElementById("boot");
  if (!boot) return;
  const wait = Math.max(0, BOOT_MIN_MS - (performance.now() - bootStarted));
  setTimeout(() => {
    boot.classList.add("launch-out");
    setTimeout(() => (boot.hidden = true), 400);
  }, wait);
}

function showScreen(id) {
  dismissBoot();
  SCREENS.forEach((s) => {
    const el = document.getElementById(s);
    if (el) el.hidden = s !== id;
  });
}

const isActivateHash = () => (location.hash || "").startsWith("#/activate");

// ---- Branding + static chrome ------------------------------------------------------
const NAV = {
  dashboard: ["dashboard", "Dashboard"],
  students: ["users", "Students"],
  import: ["upload", "Import"],
  reports: ["report", "Reports"],
  settings: ["settings", "Settings"],
  superadmin: ["shield", "Super Admin"],
};

function paintBranding() {
  const inst = state.institution;
  const name = inst?.name || APP.name;
  const tagline = inst ? APP.tagline : APP.name === "Student Ledger" ? "Institution portal" : APP.tagline;
  document.title = `${name} · ${APP.tagline}`;
  $$("[data-brand-school]").forEach((el) => (el.textContent = name));
  $$("[data-brand-tagline]").forEach((el) => (el.textContent = tagline));
  const logo = state.settings?.logoUrl || "";
  $$("[data-brand-mark]").forEach((el) => {
    el.classList.toggle("has-logo", !!logo);
    el.innerHTML = logo ? `<img src="${esc(logo)}" alt="">` : esc((name.trim()[0] || "S").toUpperCase());
  });
  const loginMark = $("#login-mark");
  if (loginMark) {
    loginMark.classList.remove("has-logo");
    loginMark.textContent = "SL";
  }
}

function paintThemeButtons() {
  $$("[data-theme-toggle]").forEach((b) => {
    const dark = isDark();
    b.innerHTML = b.classList.contains("icon-btn")
      ? icon(dark ? "sun" : "moon")
      : `${icon(dark ? "sun" : "moon", "w-4 h-4")} ${dark ? "Light" : "Dark"}`;
  });
}

function paintAccessBanner() {
  const el = $("#access-banner");
  if (!el) return;
  let html = "";
  if (state.institution && state.access === "expired") {
    html = `<div class="notice notice-warn">${icon("alert", "w-4 h-4")} <span><b>Licence expired.</b> The ledger is read-only until the licence is renewed.</span></div>`;
  } else if (state.access === "suspended") {
    html = `<div class="notice notice-neg">${icon("alert", "w-4 h-4")} <span><b>Institution suspended.</b> Changes are blocked. Contact your provider.</span></div>`;
  } else if (state.access === "pending") {
    html = `<div class="notice notice-warn">${icon("alert", "w-4 h-4")} <span><b>Not active yet.</b> This institution is waiting for activation.</span></div>`;
  }
  el.innerHTML = html;
  el.hidden = !html;
}

function paintNav() {
  const allowed = {
    dashboard: !!state.institution,
    students: !!state.institution,
    import: !!state.institution,
    reports: !!state.institution,
    settings: state.role === "admin",
    superadmin: state.isSuperAdmin,
  };
  $$("[data-nav]").forEach((a) => {
    const key = a.dataset.nav;
    const show = !!allowed[key];
    a.hidden = !show;
    const [ic, label] = NAV[key];
    a.innerHTML = a.closest(".bottom-nav")
      ? `${icon(ic, "w-5 h-5")}<span>${esc(label)}</span>`
      : `${icon(ic)}<span>${esc(label)}</span>`;
  });
}

function paintChrome() {
  paintBranding();
  paintNav();
  paintAccessBanner();
  $$("[data-signout]").forEach((b) => {
    b.innerHTML = b.classList.contains("icon-btn") ? icon("logout") : `${icon("logout", "w-4 h-4")} Sign out`;
  });
  paintThemeButtons();
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-theme-toggle]")) {
    toggleTheme();
    paintThemeButtons();
  }
});

// ---- Router -----------------------------------------------------------------------
const ROUTES = [
  { re: /^#\/dashboard$/, nav: "dashboard", title: "Dashboard", load: () => import("./dashboard.js") },
  { re: /^#\/students$/, nav: "students", title: "Students", load: () => import("./students.js") },
  { re: /^#\/student\/([^/?]+)$/, nav: "students", title: "Student", load: () => import("./ledger.js") },
  { re: /^#\/import$/, nav: "import", title: "Import", load: () => import("./import.js") },
  { re: /^#\/reports$/, nav: "reports", title: "Reports", load: () => import("./reports.js") },
  { re: /^#\/settings$/, nav: "settings", title: "Settings", load: () => import("./settings.js") },
  { re: /^#\/superadmin$/, nav: "superadmin", title: "Super Admin", load: () => import("./superadmin.js") },
];

let token = 0;
let currentModule = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function route() {
  const view = document.getElementById("view");
  if (!view) return;
  const my = ++token;
  const fullHash = location.hash || "#/dashboard";
  const [path, qs = ""] = fullHash.split("?");
  const match = ROUTES.map((r) => ({ r, m: r.re.exec(path) })).find((x) => x.m);
  if (!match) {
    location.replace("#/dashboard");
    return;
  }
  const { r, m } = match;

  // Access guards
  if (r.nav === "settings" && state.role !== "admin") {
    location.replace("#/dashboard");
    return;
  }
  if (r.nav === "superadmin" && !state.isSuperAdmin) {
    location.replace("#/dashboard");
    return;
  }
  if (["dashboard", "students", "import", "reports"].includes(r.nav) && !state.institution) {
    location.replace(state.isSuperAdmin ? "#/superadmin" : "#/dashboard");
    return;
  }

  $$("[data-nav]").forEach((a) => {
    if (a.dataset.nav === r.nav) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  const brand = state.institution?.name || APP.name;
  document.title = `${r.title} · ${brand}`;

  view.classList.add("view-leaving");
  await sleep(90);
  if (my !== token) return;

  try {
    currentModule?.cleanup?.();
  } catch (_) { /* ignore */ }
  currentModule = null;
  view.classList.remove("view-leaving");
  view.innerHTML = "";
  view.classList.remove("view-enter");
  void view.offsetWidth; // restart the CSS animation
  view.classList.add("view-enter");
  window.scrollTo(0, 0);

  const ctx = {
    args: m.slice(1),
    params: new URLSearchParams(qs),
    alive: () => my === token,
    reload: () => route(),
  };

  try {
    const mod = await r.load();
    if (my !== token) return;
    currentModule = mod;
    await mod.render(view, ctx);
  } catch (e) {
    if (my !== token) return;
    console.error(e);
    view.innerHTML = errorState(friendlyError(e));
    view.querySelector("[data-retry]")?.addEventListener("click", () => route());
  }
}

window.addEventListener("hashchange", async () => {
  if (isActivateHash()) {
    await showActivate();
    return;
  }
  if (!state.user) return;
  showScreen("app");
  route();
});
window.addEventListener("offline", () => toast("You are offline. Changes can't be saved until you reconnect.", "error"));
window.addEventListener("online", () => toast("Back online.", "success"));

// Ask the app to reload after onboarding, a settings change, etc.
window.addEventListener("ledger:refresh", async () => {
  try {
    const user = await loadContext();
    if (!user) return onSignedOut();
    paintChrome();
    if (!isActivateHash() && state.user) {
      showScreen("app");
      route();
    }
  } catch (e) {
    toast(friendlyError(e), "error");
  }
});

// ---- Activation ---------------------------------------------------------------------
async function showActivate() {
  showScreen("screen-activate");
  const root = $("#activate-root");
  if (!root) return;
  try {
    const mod = await import("./activate.js");
    await mod.render(root);
  } catch (e) {
    console.error(e);
    root.innerHTML = `<div class="card card-pad activate-wrap"><h1 class="page-title" style="font-size:1.3rem">Activation</h1><p class="text-muted" style="margin-top:.6rem">${esc(friendlyError(e))}</p><p style="margin-top:1rem"><a class="btn btn-primary" href="#/dashboard">Go to sign in</a></p></div>`;
  }
}

// ---- Auth state ---------------------------------------------------------------------
let readyShown = false;
let handling = Promise.resolve();

function queue(fn) {
  handling = handling.then(fn).catch((e) => {
    console.error(e);
    const errEl = $("#login-error");
    if (errEl) errEl.textContent = friendlyError(e);
  });
}

supabase.auth.onAuthStateChange((event) => {
  // Never await Supabase calls inside this callback; queue them for the next tick.
  queue(() => handleAuth(event));
});

async function handleAuth(event) {
  if (event === "PASSWORD_RECOVERY") {
    showScreen("screen-reset");
    return;
  }
  if (event === "SIGNED_OUT") {
    onSignedOut();
    return;
  }
  const user = await loadContext();
  if (!user) {
    if (event === "INITIAL_SESSION") onSignedOut();
    return;
  }
  paintChrome();
  if (isActivateHash()) return; // activate.js drives the onboarding screens
  onReady(user);
}

function onReady(user) {
  paintChrome();
  $$("[data-user-email]").forEach((el) => (el.textContent = user.email));
  showScreen("app");
  if (isActivateHash()) return;
  if (!location.hash || location.hash === "#" || !ROUTES.some((r) => r.re.test(location.hash.split("?")[0]))) {
    location.hash = state.institution ? "#/dashboard" : "#/superadmin";
    return;
  }
  if (!readyShown) {
    readyShown = true;
    route();
  }
}

function onSignedOut() {
  resetState();
  readyShown = false;
  token++;
  try { currentModule?.cleanup?.(); } catch (_) { /* ignore */ }
  currentModule = null;
  const view = $("#view");
  if (view) view.innerHTML = "";
  const pw = $("#login-password");
  if (pw) pw.value = "";
  paintChrome();
  if (isActivateHash()) return;
  showScreen("screen-login");
}

// ---- Boot ---------------------------------------------------------------------------
async function boot() {
  paintChrome();

  if (!isConfigured) {
    showScreen("screen-setup");
    return;
  }

  if (isActivateHash()) {
    await showActivate();
  }

  // ---- Sign in form
  const form = $("#login-form");
  const errEl = $("#login-error");
  const submit = $("#login-submit");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    const email = $("#login-email").value;
    const password = $("#login-password").value;
    if (!email || !password) {
      errEl.textContent = "Enter your email and password.";
      return;
    }
    submit.disabled = true;
    submit.innerHTML = `<span class="spinner"></span> Signing in…`;
    try {
      const { error } = await login(email, password);
      if (error) errEl.textContent = loginErrorMessage(error);
    } catch (err) {
      errEl.textContent = loginErrorMessage(err);
    } finally {
      submit.disabled = false;
      submit.textContent = "Sign in";
    }
  });

  // show / hide password
  const pwInput = $("#login-password");
  const pwToggle = $("#login-pw-toggle");
  if (pwInput && pwToggle) {
    const paintPwToggle = () => {
      const shown = pwInput.type === "text";
      pwToggle.innerHTML = icon(shown ? "eyeOff" : "eye", "w-5 h-5");
      pwToggle.setAttribute("aria-label", shown ? "Hide password" : "Show password");
      pwToggle.setAttribute("aria-pressed", String(shown));
      pwToggle.title = shown ? "Hide password" : "Show password";
    };
    paintPwToggle();
    pwToggle.addEventListener("click", () => {
      pwInput.type = pwInput.type === "text" ? "password" : "text";
      paintPwToggle();
      pwInput.focus();
    });
  }

  $("#login-reset").addEventListener("click", async () => {
    const email = $("#login-email").value.trim();
    if (!email) {
      errEl.textContent = "Type your email above first, then tap “Forgot password?”.";
      return;
    }
    try {
      const { error } = await resetPassword(email);
      if (error) throw error;
      toast("If that email has an account, a reset link is on its way.", "success");
      errEl.textContent = "";
    } catch (err) {
      errEl.textContent = loginErrorMessage(err);
    }
  });

  // ---- Create account (staff must still be added by an institution admin)
  const signupForm = $("#signup-form");
  const signupErr = $("#signup-error");
  const signupSubmit = $("#signup-submit");
  const switchBtn = $("#auth-switch");
  const switchText = $("#auth-switch-text");
  let signupMode = false;
  const setMode = (on) => {
    signupMode = on;
    form.hidden = on;
    signupForm.hidden = !on;
    switchText.textContent = on ? "Already have an account?" : "New staff member?";
    switchBtn.textContent = on ? "Sign in" : "Create account";
    errEl.textContent = "";
    signupErr.textContent = "";
  };
  switchBtn.addEventListener("click", () => setMode(!signupMode));

  signupForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    signupErr.textContent = "";
    const name = $("#signup-name").value.trim();
    const email = $("#signup-email").value.trim();
    const password = $("#signup-password").value;
    if (!name) { signupErr.textContent = "Enter your name."; return; }
    if (!email) { signupErr.textContent = "Enter your email."; return; }
    if (password.length < 6) { signupErr.textContent = "Password must be at least 6 characters."; return; }
    signupSubmit.disabled = true;
    signupSubmit.innerHTML = `<span class="spinner"></span> Creating…`;
    try {
      const { data, error } = await signUp(email, password, name);
      if (error) signupErr.textContent = loginErrorMessage(error);
      else if (!data.session) {
        signupErr.textContent = "";
        toast("Account created. Check your email for the confirmation link, then sign in.", "success", 7000);
        setMode(false);
        $("#login-email").value = email;
      } else {
        toast("Account created.", "success");
      }
    } catch (err) {
      signupErr.textContent = loginErrorMessage(err);
    } finally {
      signupSubmit.disabled = false;
      signupSubmit.textContent = "Create account";
    }
  });

  // ---- Reset password screen
  const resetForm = $("#reset-form");
  const resetErr = $("#reset-error");
  resetForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    resetErr.textContent = "";
    const pw = $("#reset-password").value;
    if (pw.length < 6) { resetErr.textContent = "Password must be at least 6 characters."; return; }
    const btn = $("#reset-submit");
    btn.disabled = true;
    try {
      const { data, error } = await updatePassword(pw);
      if (error) throw error;
      toast("Password saved. You are signed in.", "success");
      $("#reset-password").value = "";
      await loadContext();
      if (state.user) onReady(state.user);
      else showScreen("screen-login");
    } catch (err) {
      resetErr.textContent = loginErrorMessage(err);
    } finally {
      btn.disabled = false;
    }
  });

  // ---- Sign out buttons
  const doSignOut = async () => {
    try {
      await logout();
      onSignedOut();
    } catch (e) {
      toast(friendlyError(e), "error");
    }
  };
  $$("[data-signout]").forEach((b) => b.addEventListener("click", doSignOut));
  $("#denied-signout").addEventListener("click", doSignOut);
}

boot();
