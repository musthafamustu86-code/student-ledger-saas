// App entry: screens (setup / login / denied / app), hash router with page transitions.
// Firebase code is loaded lazily (dynamic import) so a missing config shows a friendly
// setup screen instead of console errors.
import { APP, isConfigured } from "./config.js";
import { icon, toast, toggleTheme, isDark, friendlyError, errorState } from "./ui.js";
import { initials } from "./utils.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const SCREENS = ["boot", "screen-setup", "screen-login", "screen-denied", "app"];

// The launch animation always gets its full play time, even when auth answers instantly.
const BOOT_MIN_MS = 3100;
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
    setTimeout(() => (boot.hidden = true), 650);
  }, wait);
}

function showScreen(id) {
  dismissBoot();
  SCREENS.forEach((s) => {
    if (s === "boot") return; // the launch overlay fades itself out above
    const el = document.getElementById(s);
    if (el) el.hidden = s !== id;
  });
}

// ---- Branding + static chrome ------------------------------------------------------
function applyBranding() {
  document.title = `${APP.schoolName} · ${APP.tagline}`;
  $$("[data-brand-school], #login-school").forEach((el) => (el.textContent = APP.schoolName));
  $$("[data-brand-tagline]").forEach((el) => (el.textContent = APP.tagline));
  $$("[data-brand-mark], #login-mark").forEach((el) => {
    if (el.querySelector("img")) return; // logo mark — nothing to letter-fill
    el.textContent = initials(APP.schoolName)[0] || "L";
  });

  const NAV = {
    dashboard: ["dashboard", "Dashboard"],
    students: ["users", "Students"],
    import: ["upload", "Import"],
    reports: ["report", "Reports"],
  };
  $$("[data-nav]").forEach((a) => {
    const [ic, label] = NAV[a.dataset.nav];
    a.innerHTML = a.closest(".bottom-nav")
      ? `${icon(ic, "w-5 h-5")}<span>${label}</span>`
      : `${icon(ic)}<span>${label}</span>`;
  });
  $$("[data-signout]").forEach((b) => {
    b.innerHTML = b.classList.contains("icon-btn") ? icon("logout") : `${icon("logout", "w-4 h-4")} Sign out`;
  });
  paintThemeButtons();
}

function paintThemeButtons() {
  $$("[data-theme-toggle]").forEach((b) => {
    const dark = isDark();
    b.innerHTML = b.classList.contains("icon-btn")
      ? icon(dark ? "sun" : "moon")
      : `${icon(dark ? "sun" : "moon", "w-4 h-4")} ${dark ? "Light" : "Dark"}`;
  });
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

  $$("[data-nav]").forEach((a) => {
    if (a.dataset.nav === r.nav) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  document.title = `${r.title} · ${APP.schoolName}`;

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

window.addEventListener("hashchange", route);
window.addEventListener("offline", () => toast("You are offline. Changes can't be saved until you reconnect.", "error"));
window.addEventListener("online", () => toast("Back online.", "success"));

// ---- Boot -------------------------------------------------------------------------
async function boot() {
  applyBranding();

  if (!isConfigured) {
    showScreen("screen-setup");
    return;
  }

  const { watchAuth, login, logout, resetPassword, loginErrorMessage } = await import("./auth.js");

  // login form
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
      await login(email, password);
    } catch (err) {
      errEl.textContent = loginErrorMessage(err);
    } finally {
      submit.disabled = false;
      submit.textContent = "Sign in";
    }
  });
  // show / hide password (eye button inside the password field).
  // Guarded: a browser holding a cached older index.html must not break sign-in.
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
      await resetPassword(email);
      toast("If that email has an account, a reset link is on its way.", "success");
      errEl.textContent = "";
    } catch (err) {
      errEl.textContent = loginErrorMessage(err);
    }
  });

  const doSignOut = async () => {
    try {
      await logout();
    } catch (e) {
      toast(friendlyError(e), "error");
    }
  };
  $$("[data-signout]").forEach((b) => b.addEventListener("click", doSignOut));
  $("#denied-signout").addEventListener("click", doSignOut);

  let started = false;
  watchAuth({
    onReady(user) {
      $$("[data-user-email]").forEach((el) => (el.textContent = user.email));
      showScreen("app");
      if (!started) {
        started = true;
        if (!location.hash) location.hash = "#/dashboard";
      }
      route();
    },
    onSignedOut() {
      started = false;
      token++; // cancel any in-flight route
      currentModule?.cleanup?.();
      currentModule = null;
      document.getElementById("view").innerHTML = "";
      $("#login-password").value = "";
      showScreen("screen-login");
    },
    onDenied(user) {
      $("#denied-email").textContent = user.email || "";
      showScreen("screen-denied");
    },
    onError(e) {
      console.error(e);
      showScreen("screen-login");
      errEl.textContent = friendlyError(e);
    },
  });
}

boot();
