// Activation / onboarding: #/activate?token=<64 hex chars>
// Step 1: check the invite link. Step 2: create the admin account or sign in.
// Step 3: four-step onboarding form (institution, admin, ledger settings, review).
import { rpc, supabase } from "./db.js";
import { esc, formatNumber } from "./utils.js";
import { icon, toast, setBusy, friendlyError } from "./ui.js";
import { login, signUp, loginErrorMessage, loadContext } from "./auth.js";
import { state } from "./state.js";

const TOKEN_RE = /^[0-9a-f]{64}$/;

function getToken() {
  const qs = (location.hash || "").split("?")[1] || "";
  return new URLSearchParams(qs).get("token") || "";
}

const LICENCE_LABEL = {
  trial: "Free trial",
  monthly: "Monthly plan",
  yearly: "Yearly plan",
  lifetime: "Lifetime licence",
  custom: "Custom licence",
};

const TIMEZONES = [
  "Asia/Kolkata", "Asia/Dubai", "Asia/Karachi", "Asia/Dhaka", "Asia/Singapore",
  "Asia/Riyadh", "Europe/London", "America/New_York", "UTC",
];

function shell(inner) {
  return `<div style="width:100%;display:grid;place-items:center;padding:1rem"><div class="activate-wrap">${inner}</div></div>`;
}

function errorCard(title, text) {
  return shell(`<div class="card card-pad" style="text-align:center">
    <div class="empty-icon" style="margin:0 auto .9rem;background:var(--neg-soft);color:var(--neg)">${icon("alert", "w-6 h-6")}</div>
    <h1 class="page-title" style="font-size:1.35rem">${esc(title)}</h1>
    <p class="text-muted" style="margin:.7rem 0 1.2rem">${esc(text)}</p>
    <a class="btn btn-primary" href="#/dashboard">Go to sign in</a>
  </div>`);
}

function licenceSummary(info) {
  const label = LICENCE_LABEL[info.licence_type] || info.licence_type;
  const dur = info.licence_type === "lifetime"
    ? "No expiry"
    : `${formatNumber(info.duration_days || 0)} days`;
  return `<div class="flex gap-2 flex-wrap" style="margin-top:.5rem">
    <span class="badge badge-pos">${esc(label)}</span>
    <span class="badge badge-muted">${esc(dur)}</span>
    <span class="badge badge-muted">Up to ${formatNumber(info.max_students)} students</span>
    <span class="badge badge-muted">Up to ${formatNumber(info.max_staff)} staff</span>
  </div>`;
}

export async function render(root) {
  const token = getToken();
  if (!TOKEN_RE.test(token)) {
    root.innerHTML = errorCard("This activation link is not valid", "Check that you copied the full link from your invite message.");
    return;
  }

  root.innerHTML = shell(`<div class="card card-pad"><div class="skel" style="height:1.4rem;width:50%"></div><div class="skel" style="height:4rem;margin-top:1rem"></div></div>`);

  let info;
  try {
    info = await rpc("validate_activation_token", { p_token: token });
  } catch (e) {
    root.innerHTML = errorCard("Could not check the link", friendlyError(e));
    return;
  }
  if (!info?.valid) {
    const reasons = {
      used: ["This activation link was already used", "Each invite link works once. Sign in if you already activated your institution."],
      expired: ["This activation link has expired", "Ask your provider for a new activation link."],
      revoked: ["This activation link was cancelled", "Ask your provider for a new activation link."],
      invalid: ["This activation link is not valid", "Check that you copied the full link from your invite message."],
    };
    const [t, x] = reasons[info?.reason] || reasons.invalid;
    root.innerHTML = errorCard(t, x);
    return;
  }

  // Already signed in? Go straight to the onboarding form.
  const { data: sess } = await supabase.auth.getSession();
  if (sess?.session?.user) {
    renderOnboarding(root, token, info, sess.session.user);
    return;
  }
  renderAuth(root, token, info);
}

// ---- Step 2: create account or sign in ---------------------------------------------
function renderAuth(root, token, info) {
  let mode = "signup";

  const paint = () => {
    const isSignup = mode === "signup";
    root.innerHTML = shell(`
      <div class="card card-pad">
        <div class="flex items-center gap-3" style="margin-bottom:1rem">
          <div class="brand-mark">SL</div>
          <div>
            <div class="font-display" style="font-size:1.2rem;font-weight:600">Activate your institution</div>
            <div class="text-muted" style="font-size:.8rem">Student Ledger</div>
          </div>
        </div>
        <div class="notice" style="margin-bottom:1.1rem">
          <div><b>Your invite is valid.</b> Create the institution admin account to continue.</div>
          ${licenceSummary(info)}
        </div>
        <form id="act-auth" novalidate class="space-y-4">
          ${isSignup ? `<div>
            <label class="label" for="act-name">Your full name *</label>
            <input id="act-name" class="input" type="text" autocomplete="name" maxlength="120" required />
          </div>` : ""}
          <div>
            <label class="label" for="act-email">Email *</label>
            <input id="act-email" class="input" type="email" autocomplete="email" inputmode="email" required />
          </div>
          <div>
            <label class="label" for="act-password">Password (at least 6 characters) *</label>
            <input id="act-password" class="input" type="password" autocomplete="${isSignup ? "new-password" : "current-password"}" minlength="6" required />
          </div>
          <p id="act-err" class="field-error" role="alert"></p>
          <button id="act-submit" class="btn btn-primary" style="width:100%" type="submit">${isSignup ? "Create account and continue" : "Sign in and continue"}</button>
        </form>
        <p class="text-muted" style="font-size:.82rem;margin-top:1rem;text-align:center">
          ${isSignup ? "Already have an account?" : "New here?"}
          <button id="act-switch" class="btn btn-ghost btn-sm" type="button" style="padding:.15rem .4rem">${isSignup ? "Sign in" : "Create account"}</button>
        </p>
        <p class="text-muted" style="font-size:.74rem;margin-top:.4rem;text-align:center"><a href="#/dashboard" style="color:inherit;text-decoration:underline">Back to sign in</a></p>
      </div>`);

    root.querySelector("#act-switch").addEventListener("click", () => {
      mode = mode === "signup" ? "signin" : "signup";
      paint();
    });

    root.querySelector("#act-auth").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = root.querySelector("#act-err");
      err.textContent = "";
      const email = root.querySelector("#act-email").value.trim();
      const password = root.querySelector("#act-password").value;
      const name = isSignup ? root.querySelector("#act-name").value.trim() : "";
      if (isSignup && !name) { err.textContent = "Enter your full name."; return; }
      if (!email) { err.textContent = "Enter your email."; return; }
      if (password.length < 6) { err.textContent = "Password must be at least 6 characters."; return; }
      const btn = root.querySelector("#act-submit");
      setBusy(btn, true, isSignup ? "Creating account…" : "Signing in…");
      try {
        if (isSignup) {
          const { data, error } = await signUp(email, password, name);
          if (error) throw error;
          if (!data.session) {
            err.textContent = "Account created. Check your email for the confirmation link, then open this activation link again.";
            setBusy(btn, false);
            return;
          }
          renderOnboarding(root, token, info, data.session.user);
        } else {
          const { data, error } = await login(email, password);
          if (error) throw error;
          renderOnboarding(root, token, info, data.session.user);
        }
      } catch (ex) {
        err.textContent = loginErrorMessage(ex);
        setBusy(btn, false);
      }
    });
  };
  paint();
}

// ---- Step 3: onboarding form -------------------------------------------------------
function defaultPrefix(name) {
  const letters = String(name || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (letters.slice(0, 2) || "SL").padEnd(2, "L");
}

function renderOnboarding(root, token, info, user) {
  let step = 1;
  const data = {
    name: "", type: "school", address: "", phone: "", email: "",
    adminName: user.user_metadata?.full_name || "", adminEmail: user.email || "",
    year: "", prefix: "", classes: "", currency: "INR", timezone: "Asia/Kolkata", footer: "",
  };
  if (state.user?.id === user.id && state.institution) {
    // Already onboarded with this login.
    location.hash = "#/dashboard";
    window.dispatchEvent(new CustomEvent("ledger:refresh"));
    return;
  }

  const stepTitles = ["Institution", "Administrator", "Ledger settings", "Review"];

  const paint = () => {
    root.innerHTML = shell(`
      <div class="card card-pad">
        <div class="flex items-center justify-between gap-3" style="margin-bottom:1rem">
          <div class="flex items-center gap-3">
            <div class="brand-mark">SL</div>
            <div>
              <div class="font-display" style="font-size:1.2rem;font-weight:600">Set up your institution</div>
              <div class="text-muted" style="font-size:.8rem">Step ${step} of 4 · ${esc(stepTitles[step - 1])}</div>
            </div>
          </div>
          <span class="text-muted" style="font-size:.78rem">${esc(data.adminEmail)}</span>
        </div>
        <div class="progress" style="margin-bottom:1.2rem"><div style="width:${step * 25}%"></div></div>
        <form id="onb-form" novalidate class="space-y-4">
          ${stepBody()}
          <p id="onb-err" class="field-error" role="alert"></p>
        </form>
      </div>`);

    const form = root.querySelector("#onb-form");
    const err = root.querySelector("#onb-err");

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const val = (id) => root.querySelector(id)?.value?.trim() ?? "";

      if (step === 1) {
        data.name = val("#o-name");
        data.type = val("#o-type");
        data.address = val("#o-address");
        data.phone = val("#o-phone");
        data.email = val("#o-email");
        if (!data.name) { err.textContent = "Institution name is required."; return; }
        if (data.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) { err.textContent = "Enter a valid institution email address."; return; }
        data.prefix = defaultPrefix(data.name);
        step = 2;
        paint();
        return;
      }
      if (step === 2) {
        data.adminName = val("#o-admin");
        if (!data.adminName) { err.textContent = "Administrator name is required."; return; }
        step = 3;
        paint();
        return;
      }
      if (step === 3) {
        data.year = val("#o-year");
        data.prefix = (val("#o-prefix") || defaultPrefix(data.name)).toUpperCase();
        data.classes = val("#o-classes");
        data.currency = (val("#o-currency") || "INR").toUpperCase();
        data.timezone = val("#o-tz") || "Asia/Kolkata";
        data.footer = root.querySelector("#o-footer")?.value?.trim() || "";
        if (!/^[A-Z0-9]{2,6}$/.test(data.prefix)) { err.textContent = "Student ID prefix must be 2 to 6 letters or digits."; return; }
        if (!/^[A-Z]{3}$/.test(data.currency)) { err.textContent = "Currency must be a 3-letter code (for example INR)."; return; }
        step = 4;
        paint();
        return;
      }

      // Step 4: send to the server
      const btn = root.querySelector("#o-submit");
      setBusy(btn, true, "Creating…");
      const classes = data.classes.split(",").map((c) => c.trim()).filter(Boolean);
      try {
        const res = await rpc("complete_onboarding", {
          p_token: token,
          p_institution: {
            name: data.name, address: data.address, phone: data.phone,
            email: data.email, inst_type: data.type,
          },
          p_admin: { full_name: data.adminName },
          p_settings: {
            academic_year: data.year, classes, currency: data.currency, timezone: data.timezone,
            report_footer: data.footer, id_prefix: data.prefix,
          },
        });
        toast("Your institution is ready.", "success");
        location.hash = "#/dashboard";
        window.dispatchEvent(new CustomEvent("ledger:refresh", { detail: { institutionId: res?.institution_id } }));
        // Make sure state is loaded even if the hash was already #/dashboard
        await loadContext();
        window.dispatchEvent(new CustomEvent("ledger:refresh"));
      } catch (ex) {
        err.textContent = friendlyError(ex);
        setBusy(btn, false);
      }
    });
  };

  const stepBody = () => {
    if (step === 1) {
      const types = [["school", "School"], ["college", "College"], ["academy", "Academy / Tuition centre"], ["other", "Other"]];
      return `
        <div>
          <label class="label" for="o-name">Institution name *</label>
          <input id="o-name" class="input" maxlength="160" value="${esc(data.name)}" autocomplete="organization" />
        </div>
        <div>
          <label class="label" for="o-type">Type</label>
          <select id="o-type" class="input">${types.map(([v, l]) => `<option value="${v}" ${data.type === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </div>
        <div>
          <label class="label" for="o-address">Address</label>
          <input id="o-address" class="input" maxlength="500" value="${esc(data.address)}" />
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div><label class="label" for="o-phone">Phone</label><input id="o-phone" class="input" maxlength="30" value="${esc(data.phone)}" /></div>
          <div><label class="label" for="o-email">Email</label><input id="o-email" class="input" type="email" maxlength="160" value="${esc(data.email)}" /></div>
        </div>
        <div class="flex justify-end"><button class="btn btn-primary" type="submit">Continue</button></div>`;
    }
    if (step === 2) {
      return `
        <div>
          <label class="label" for="o-admin">Administrator full name *</label>
          <input id="o-admin" class="input" maxlength="120" value="${esc(data.adminName)}" />
          <p class="field-hint">Signed in as ${esc(data.adminEmail)}</p>
        </div>
        <div class="flex justify-between gap-2">
          <button class="btn btn-ghost" type="button" id="o-back">Back</button>
          <button class="btn btn-primary" type="submit">Continue</button>
        </div>`;
    }
    if (step === 3) {
      return `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div><label class="label" for="o-year">Academic year</label><input id="o-year" class="input" maxlength="40" placeholder="e.g. 2026-27" value="${esc(data.year)}" /></div>
          <div><label class="label" for="o-prefix">Student ID prefix</label><input id="o-prefix" class="input money" maxlength="6" value="${esc(data.prefix || defaultPrefix(data.name))}" /></div>
        </div>
        <div>
          <label class="label" for="o-classes">Classes (comma separated)</label>
          <input id="o-classes" class="input" placeholder="Nursery, LKG, UKG, 1, 2, 3, 4, 5" value="${esc(data.classes)}" />
          <p class="field-hint">Used as suggestions in the class field and filter. You can change this later.</p>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div><label class="label" for="o-currency">Currency code</label><input id="o-currency" class="input money" maxlength="3" value="${esc(data.currency)}" /></div>
          <div><label class="label" for="o-tz">Time zone</label><select id="o-tz" class="input">${TIMEZONES.map((tz) => `<option value="${tz}" ${data.timezone === tz ? "selected" : ""}>${tz}</option>`).join("")}</select></div>
        </div>
        <div>
          <label class="label" for="o-footer">Report footer (optional)</label>
          <input id="o-footer" class="input" maxlength="300" value="${esc(data.footer)}" placeholder="Shown at the bottom of printed reports" />
        </div>
        <div class="flex justify-between gap-2">
          <button class="btn btn-ghost" type="button" id="o-back">Back</button>
          <button class="btn btn-primary" type="submit">Review</button>
        </div>`;
    }
    const classes = data.classes.split(",").map((c) => c.trim()).filter(Boolean);
    const label = LICENCE_LABEL[info.licence_type] || info.licence_type;
    return `
      <dl class="grid sm:grid-cols-2 gap-x-6 gap-y-3" style="font-size:.9rem">
        <div><dt class="stat-label">Institution</dt><dd>${esc(data.name)}</dd></div>
        <div><dt class="stat-label">Type</dt><dd>${esc(data.type)}</dd></div>
        <div><dt class="stat-label">Administrator</dt><dd>${esc(data.adminName)} (${esc(data.adminEmail)})</dd></div>
        <div><dt class="stat-label">Licence</dt><dd>${esc(label)}${info.licence_type === "lifetime" ? "" : ` · ${formatNumber(info.duration_days || 0)} days`}</dd></div>
        <div><dt class="stat-label">Academic year</dt><dd>${esc(data.year || "—")}</dd></div>
        <div><dt class="stat-label">Student ID prefix</dt><dd class="money">${esc(data.prefix)}-001</dd></div>
        <div><dt class="stat-label">Classes</dt><dd>${esc(classes.length ? classes.join(", ") : "—")}</dd></div>
        <div><dt class="stat-label">Time zone</dt><dd>${esc(data.timezone)}</dd></div>
      </dl>
      <div class="notice">After you confirm, the institution is created and you become its admin. You can add a logo and staff in Settings.</div>
      <div class="flex justify-between gap-2">
        <button class="btn btn-ghost" type="button" id="o-back">Back</button>
        <button class="btn btn-primary" id="o-submit" type="submit">Create my institution</button>
      </div>`;
  };

  root.addEventListener("click", (e) => {
    if (e.target.id === "o-back") {
      step = Math.max(1, step - 1);
      paint();
    }
  });

  paint();
}
