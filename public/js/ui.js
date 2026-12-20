// UI helpers shared by every view: icons, toasts, modals, confirm dialogs,
// skeletons, empty states, count-up, entrance animations, theme.
import { esc, formatINR, AppError } from "./utils.js";

// ---- Icons (Feather-style, inline so there is no extra request) ----------------------
const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  report: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  sun: '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  down: '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
  up: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  edit: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  archive: '<polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/>',
  restore: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  chat: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  back: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
  key: '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  undo: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
};

export function icon(name, cls = "w-5 h-5") {
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

// ---- Toasts ------------------------------------------------------------------------
export function toast(message, type = "info", ms = 3800) {
  const host = document.getElementById("toasts");
  if (!host) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.setAttribute("role", type === "error" ? "alert" : "status");
  el.innerHTML = `<span>${esc(message)}</span>`;
  host.appendChild(el);
  const remove = () => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 220);
  };
  setTimeout(remove, type === "error" ? Math.max(ms, 6000) : ms);
  el.addEventListener("click", remove);
}

// ---- Modals --------------------------------------------------------------------------
const modalStack = [];

/**
 * Open a modal. `html` is the inner markup. Anything with [data-close] closes it.
 * Returns { el, close }.
 */
export function openModal(html, { size = "md", dismissible = true, onClose } = {}) {
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  overlay.innerHTML = `<div class="modal modal-${size}" role="dialog" aria-modal="true">${html}</div>`;
  const el = overlay.firstElementChild;
  const previouslyFocused = document.activeElement;
  let closed = false;

  const entry = { overlay, dismissible, close: null };
  function close(result) {
    if (closed) return;
    closed = true;
    const i = modalStack.indexOf(entry);
    if (i >= 0) modalStack.splice(i, 1);
    overlay.remove();
    if (!modalStack.length) document.body.classList.remove("modal-open");
    if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
    onClose?.(result);
  }
  entry.close = close;

  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay && dismissible) close();
  });
  overlay.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) close();
  });

  modalStack.push(entry);
  document.body.classList.add("modal-open");
  document.body.appendChild(overlay);
  setTimeout(() => el.querySelector("[autofocus], input:not([type=hidden]), textarea, select, button")?.focus(), 30);
  return { el, close };
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && modalStack.length) {
    const top = modalStack[modalStack.length - 1];
    if (top.dismissible) top.close();
  }
});

/** Promise-based confirmation. tone: "primary" | "danger" | "pos" */
export function confirmDialog({ title, message, confirmText = "Confirm", cancelText = "Cancel", tone = "primary" }) {
  return new Promise((resolve) => {
    const cls = tone === "danger" ? "btn-neg-solid" : tone === "pos" ? "btn-pos" : "btn-primary";
    let answer = false;
    const { el, close } = openModal(
      `<h3 class="modal-title">${esc(title)}</h3>
       <div class="text-muted" style="margin:.7rem 0 1.3rem;font-size:.92rem;line-height:1.5">${message}</div>
       <div class="flex gap-2 justify-end">
         <button type="button" class="btn btn-ghost" data-close>${esc(cancelText)}</button>
         <button type="button" class="btn ${cls}" data-confirm autofocus>${esc(confirmText)}</button>
       </div>`,
      { size: "sm", onClose: () => resolve(answer) }
    );
    el.querySelector("[data-confirm]").addEventListener("click", () => {
      answer = true;
      close();
    });
  });
}

// ---- Buttons / loading --------------------------------------------------------------
export function setBusy(btn, busy, busyLabel) {
  if (!btn) return;
  if (busy) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.innerHTML = `<span class="spinner"></span>${busyLabel ? " " + esc(busyLabel) : ""}`;
  } else {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    if (btn.dataset.label !== undefined) btn.innerHTML = btn.dataset.label;
  }
}

// ---- Skeletons, empty and error states -------------------------------------------------
export function skeletonLines(n = 5, h = "3.2rem") {
  return Array.from({ length: n }, () => `<div class="skel" style="height:${h};margin:.6rem 1rem"></div>`).join("");
}

export function skeletonCards(n = 4) {
  return `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">${Array.from(
    { length: n },
    () => `<div class="card card-pad"><div class="skel" style="height:.8rem;width:40%"></div><div class="skel" style="height:2rem;width:70%;margin-top:.9rem"></div></div>`
  ).join("")}</div>`;
}

export function emptyState({ iconName = "inbox", title, text = "", actionHtml = "" }) {
  return `<div class="empty">
    <div class="empty-icon">${icon(iconName, "w-6 h-6")}</div>
    <div class="font-display" style="font-size:1.15rem;font-weight:600">${esc(title)}</div>
    ${text ? `<p class="text-muted" style="margin:.4rem auto 0;max-width:26rem;font-size:.9rem">${esc(text)}</p>` : ""}
    ${actionHtml ? `<div style="margin-top:1.1rem">${actionHtml}</div>` : ""}
  </div>`;
}

export function errorState(message, retryLabel = "Try again") {
  return `<div class="card card-pad"><div class="empty">
    <div class="empty-icon" style="background:var(--neg-soft);color:var(--neg)">${icon("alert", "w-6 h-6")}</div>
    <div class="font-display" style="font-size:1.15rem;font-weight:600">Something went wrong</div>
    <p class="text-muted" style="margin:.4rem auto 0;max-width:30rem;font-size:.9rem">${esc(message)}</p>
    <div style="margin-top:1.1rem"><button class="btn btn-primary" data-retry type="button">${esc(retryLabel)}</button></div>
  </div></div>`;
}

/** Turn any thrown error into a sentence a school admin can act on. */
export function friendlyError(e) {
  if (!e) return "Unknown error.";
  if (e instanceof AppError || e.name === "AppError") return e.message;
  if (e.name === "DbError") {
    const c = String(e.code || "");
    const m = String(e.message || "");
    if (c === "28000" || c === "PGRST301" || /JWT expired|invalid claim|session expired/i.test(m))
      return "Your session expired. Please sign in again.";
    if (/failed to fetch|networkerror|load failed|network request/i.test(m))
      return "Network problem. Check your internet connection and try again.";
    return m || "The request failed. Please try again.";
  }
  const code = e.code || "";
  const msg = String(e.message || "");
  if (code === "permission-denied")
    return "Permission denied. Either this account is not an approved admin, or the change was rejected by a security rule (for example a withdrawal larger than the balance).";
  if (code === "unavailable" || code === "auth/network-request-failed" || /offline|network/i.test(msg))
    return "Network problem. Check your internet connection and try again.";
  if (code === "failed-precondition" && /index/i.test(msg))
    return "This search needs a Firestore index. Deploy firestore.indexes.json (see README) and wait a minute or two for it to build.";
  if (code === "resource-exhausted") return "The free daily Firestore quota has been reached. It resets automatically (Pacific time midnight).";
  if (code === "aborted" || code === "already-exists")
    return "Another change happened at the same moment. Please try again.";
  if (code === "unauthenticated") return "Your session expired. Please sign in again.";
  return msg || "Unexpected error. Please try again.";
}

// ---- Motion -------------------------------------------------------------------------
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Animate a number from `from` to `to` inside `el`. */
export function countUp(el, to, { from = 0, duration = 750, format = formatINR } = {}) {
  if (!el) return;
  const target = Number(to) || 0;
  if (reduceMotion() || from === target) {
    el.textContent = format(target);
    return;
  }
  const start = performance.now();
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    el.textContent = format(from + (target - from) * ease(t));
    if (t < 1) requestAnimationFrame(tick);
    else el.textContent = format(target);
  };
  requestAnimationFrame(tick);
}

/** Staggered entrance for every [data-reveal] inside root. */
export function staggerIn(root) {
  root.querySelectorAll("[data-reveal]").forEach((el, i) => el.style.setProperty("--i", String(i)));
}

/** Animated tick used after a money entry is saved. tone: "pos" | "neg" */
export function successMark(tone = "pos") {
  return `<svg class="success-mark ${tone}" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="25"/><path d="M14 27l8 8 16-17"/></svg>`;
}

// ---- Theme -------------------------------------------------------------------------
export function isDark() {
  return document.documentElement.classList.contains("dark");
}

export function toggleTheme() {
  const dark = document.documentElement.classList.toggle("dark");
  try {
    localStorage.setItem("theme", dark ? "dark" : "light");
  } catch (_) { /* private mode */ }
  document.dispatchEvent(new CustomEvent("themechange"));
  return dark;
}
