// Super Admin (platform owner): create activation links, manage institutions,
// licences and payments. Platform admins never see student financial records.
import { rpc } from "./db.js";
import { esc, formatNumber, formatINR, fmtDate, todayStr } from "./utils.js";
import {
  icon, toast, openModal, confirmDialog, setBusy, friendlyError, errorState, skeletonCards,
} from "./ui.js";

const LICENCE_TYPES = [
  ["trial", "Free trial"],
  ["monthly", "Monthly plan"],
  ["yearly", "Yearly plan"],
  ["lifetime", "Lifetime licence"],
  ["custom", "Custom licence"],
];
const LICENCE_LABEL = Object.fromEntries(LICENCE_TYPES);

const day = (iso) => (iso ? fmtDate(String(iso).slice(0, 10)) : "—");

let SA = null;
export function cleanup() { SA = null; }

function statusBadge(status) {
  const map = { active: "badge-pos", suspended: "badge-neg", pending: "badge-warn" };
  return `<span class="badge ${map[status] || "badge-muted"}">${esc(status || "—")}</span>`;
}

function licenceBadge(inst) {
  if (!inst.licence_type) return `<span class="badge badge-warn">No licence</span>`;
  const s = inst.licence_status;
  const cls = s === "expired" ? "badge-neg" : s === "lifetime" ? "badge-muted" : "badge-pos";
  return `<span class="badge ${cls}">${esc(LICENCE_LABEL[inst.licence_type] || inst.licence_type)}</span>`;
}

// ---- Activation link ----------------------------------------------------------------
function paintLinkBox(token) {
  const link = `${location.origin}${location.pathname}#/activate?token=${token}`;
  const box = document.getElementById("sa-link");
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `
    <div class="notice" style="flex-direction:column;align-items:stretch;gap:.6rem">
      <div><b>Activation link ready.</b> Send this link to the new institution. It works once.</div>
      <div class="flex gap-2 flex-wrap">
        <input id="sa-link-input" class="input money" readonly value="${esc(link)}" style="flex:1;min-width:14rem;font-size:.78rem" />
        <button class="btn btn-primary btn-sm" id="sa-copy" type="button">${icon("check", "w-4 h-4")} Copy link</button>
        <a class="btn btn-ghost btn-sm" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open</a>
      </div>
    </div>`;
  box.querySelector("#sa-copy").addEventListener("click", async (e) => {
    const input = box.querySelector("#sa-link-input");
    try {
      await navigator.clipboard.writeText(link);
      toast("Link copied.", "success");
    } catch (_) {
      input.select();
      document.execCommand?.("copy");
      toast("Link selected. Copy it now.", "info");
    }
  });
}

// ---- Institution actions ------------------------------------------------------------
function openLicenceDialog(inst, onSaved) {
  const isLifetime = false;
  const { el, close } = openModal(`
    <form id="lic-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Assign licence — ${esc(inst.name)}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <div class="grid sm:grid-cols-2 gap-4">
        <div>
          <label class="label" for="lic-type">Plan</label>
          <select id="lic-type" class="input">
            ${LICENCE_TYPES.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="label" for="lic-days">Duration (days)</label>
          <input id="lic-days" class="input money" inputmode="numeric" value="30" />
          <p class="field-hint">Not used for lifetime.</p>
        </div>
        <div>
          <label class="label" for="lic-students">Max students</label>
          <input id="lic-students" class="input money" inputmode="numeric" value="${esc(String(inst.licence_max_students || 1000))}" />
        </div>
        <div>
          <label class="label" for="lic-staff">Max staff</label>
          <input id="lic-staff" class="input money" inputmode="numeric" value="${esc(String(inst.licence_max_staff || 50))}" />
        </div>
      </div>
      <div style="margin-top:.9rem">
        <label class="label" for="lic-notes">Notes (optional)</label>
        <input id="lic-notes" class="input" maxlength="500" placeholder="e.g. Bank transfer ref" />
      </div>
      <p class="field-error" id="lic-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="lic-save">Assign licence</button>
      </div>
    </form>`);
  const $ = (s) => el.querySelector(s);
  const typeSel = $("#lic-type");
  typeSel.addEventListener("change", () => { $("#lic-days").disabled = typeSel.value === "lifetime" && isLifetime; });
  $("#lic-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#lic-err");
    err.textContent = "";
    const type = typeSel.value;
    const days = Number($("#lic-days").value) || 0;
    const maxStudents = Number($("#lic-students").value) || 0;
    const maxStaff = Number($("#lic-staff").value) || 0;
    if (type !== "lifetime" && (days < 1 || days > 3650)) { err.textContent = "Enter a duration from 1 to 3650 days."; return; }
    if (maxStudents < 1 || maxStaff < 1) { err.textContent = "Student and staff limits must be positive."; return; }
    const btn = $("#lic-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("superadmin_assign_licence", {
        p_institution_id: inst.id,
        p_type: type,
        p_duration_days: type === "lifetime" ? null : days,
        p_max_students: maxStudents,
        p_max_staff: maxStaff,
        p_notes: $("#lic-notes").value.trim(),
      });
      close();
      toast("Licence assigned.", "success");
      onSaved?.();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });
}

function openExtendDialog(inst, onSaved) {
  const { el, close } = openModal(`
    <form id="ext-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Extend licence — ${esc(inst.name)}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <div>
        <label class="label" for="ext-days">Add days</label>
        <input id="ext-days" class="input money" inputmode="numeric" value="30" />
        <p class="field-hint">Days are added from today, or from the current expiry date if it is later.</p>
      </div>
      <p class="field-error" id="ext-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="ext-save">Extend</button>
      </div>
    </form>`);
  el.querySelector("#ext-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = el.querySelector("#ext-err");
    err.textContent = "";
    const days = Number(el.querySelector("#ext-days").value) || 0;
    if (days < 1 || days > 3650) { err.textContent = "Enter 1 to 3650 days."; return; }
    const btn = el.querySelector("#ext-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("superadmin_extend_licence", { p_institution_id: inst.id, p_days: days });
      close();
      toast("Licence extended.", "success");
      onSaved?.();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });
}

function openPaymentDialog(inst, onSaved) {
  const { el, close } = openModal(`
    <form id="pay-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Record payment — ${esc(inst.name)}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <div class="grid sm:grid-cols-2 gap-4">
        <div>
          <label class="label" for="pay-amount">Amount (₹) *</label>
          <input id="pay-amount" class="input money" inputmode="numeric" placeholder="0" />
        </div>
        <div>
          <label class="label" for="pay-date">Paid on</label>
          <input id="pay-date" class="input" type="date" value="${todayStr()}" />
        </div>
        <div>
          <label class="label" for="pay-method">Method</label>
          <input id="pay-method" class="input" maxlength="60" placeholder="UPI, bank transfer, cash" />
        </div>
        <div>
          <label class="label" for="pay-ref">Reference</label>
          <input id="pay-ref" class="input" maxlength="120" placeholder="Transaction ID" />
        </div>
      </div>
      <p class="field-error" id="pay-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="pay-save">Save payment</button>
      </div>
    </form>`);
  el.querySelector("#pay-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = el.querySelector("#pay-err");
    err.textContent = "";
    const amount = Number(el.querySelector("#pay-amount").value);
    if (!Number.isFinite(amount) || amount < 0 || el.querySelector("#pay-amount").value.trim() === "") {
      err.textContent = "Enter the payment amount.";
      return;
    }
    const btn = el.querySelector("#pay-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("superadmin_record_payment", {
        p_institution_id: inst.id,
        p_licence_id: null,
        p_amount: amount,
        p_paid_on: el.querySelector("#pay-date").value || todayStr(),
        p_method: el.querySelector("#pay-method").value.trim(),
        p_reference: el.querySelector("#pay-ref").value.trim(),
      });
      close();
      toast("Payment recorded.", "success");
      onSaved?.();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });
}

// ---- Page ---------------------------------------------------------------------------
export async function render(root, ctx) {
  SA = { root, ctx };
  root.innerHTML = `
    <h1 class="page-title" style="margin-bottom:1.1rem">Super Admin</h1>
    <div id="sa-stats">${skeletonCards(4)}</div>
    <div class="card card-pad" style="margin-top:1rem" data-reveal>
      <h2 class="font-display" style="font-size:1.15rem;font-weight:600;margin-bottom:.9rem">Create activation link</h2>
      <form id="sa-token-form" novalidate class="space-y-4">
        <div class="grid sm:grid-cols-2 lg:grid-cols-5 gap-3" style="align-items:end">
          <div>
            <label class="label" for="t-type">Plan</label>
            <select id="t-type" class="input">
              ${LICENCE_TYPES.map(([v, l]) => `<option value="${v}" ${v === "trial" ? "selected" : ""}>${esc(l)}</option>`).join("")}
            </select>
          </div>
          <div>
            <label class="label" for="t-days">Duration (days)</label>
            <input id="t-days" class="input money" inputmode="numeric" value="14" />
          </div>
          <div>
            <label class="label" for="t-students">Max students</label>
            <input id="t-students" class="input money" inputmode="numeric" value="1000" />
          </div>
          <div>
            <label class="label" for="t-staff">Max staff</label>
            <input id="t-staff" class="input money" inputmode="numeric" value="50" />
          </div>
          <div>
            <label class="label" for="t-hours">Link valid (hours)</label>
            <input id="t-hours" class="input money" inputmode="numeric" value="72" />
          </div>
        </div>
        <p class="field-error" id="t-err" role="alert"></p>
        <div class="flex justify-end"><button class="btn btn-primary" id="t-create" type="submit">${icon("plus", "w-4 h-4")} Create link</button></div>
      </form>
      <div id="sa-link" hidden style="margin-top:1rem"></div>
    </div>

    <div class="card" style="margin-top:1rem" data-reveal>
      <div class="flex items-center justify-between gap-3" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600">Activation links</h2>
        <button class="btn btn-ghost btn-sm" id="sa-reload" type="button">${icon("refresh", "w-4 h-4")} Refresh</button>
      </div>
      <div id="sa-tokens"></div>
    </div>

    <div class="card" style="margin-top:1rem" data-reveal>
      <div style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600">Institutions</h2>
      </div>
      <div id="sa-inst"></div>
    </div>`;

  const $ = (s) => root.querySelector(s);

  const typeSel = $("#t-type");
  typeSel.addEventListener("change", () => {
    $("#t-days").disabled = typeSel.value === "lifetime";
  });

  $("#sa-token-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#t-err");
    err.textContent = "";
    const type = typeSel.value;
    const days = Number($("#t-days").value) || 0;
    const maxStudents = Number($("#t-students").value) || 0;
    const maxStaff = Number($("#t-staff").value) || 0;
    const hours = Number($("#t-hours").value) || 0;
    if (type !== "lifetime" && (days < 1 || days > 3650)) { err.textContent = "Enter a duration from 1 to 3650 days."; return; }
    if (maxStudents < 1 || maxStaff < 1) { err.textContent = "Student and staff limits must be positive."; return; }
    if (hours < 1 || hours > 2160) { err.textContent = "Link validity must be 1 to 2160 hours."; return; }
    const btn = $("#t-create");
    setBusy(btn, true, "Creating…");
    try {
      const res = await rpc("superadmin_create_token", {
        p_licence_type: type,
        p_duration_days: type === "lifetime" ? null : days,
        p_max_students: maxStudents,
        p_max_staff: maxStaff,
        p_expires_hours: hours,
      });
      paintLinkBox(res.token);
      toast("Activation link created.", "success");
      loadAll();
    } catch (ex) {
      console.error(ex);
      err.textContent = friendlyError(ex);
    } finally {
      setBusy(btn, false);
    }
  });

  $("#sa-reload").addEventListener("click", () => loadAll());

  // ---- Data loading
  async function loadAll() {
    try {
      const [stats, institutions, tokens] = await Promise.all([
        rpc("superadmin_stats"),
        rpc("superadmin_list_institutions"),
        rpc("superadmin_list_tokens"),
      ]);
      if (!ctx.alive()) return;
      paintStats(stats || {});
      paintInstitutions(institutions || []);
      paintTokens(tokens || []);
    } catch (e) {
      if (!ctx.alive()) return;
      console.error(e);
      const msg = friendlyError(e);
      $("#sa-stats").innerHTML = errorState(msg);
      $("#sa-tokens").innerHTML = "";
      $("#sa-inst").innerHTML = "";
      $("#sa-stats").querySelector("[data-retry]")?.addEventListener("click", loadAll);
    }
  }

  function paintStats(s) {
    const cards = [
      ["Institutions", `${formatNumber(s.total_institutions || 0)}`, `${formatNumber(s.active_institutions || 0)} active · ${formatNumber(s.suspended_institutions || 0)} suspended`],
      ["Students", `${formatNumber(s.total_students || 0)}`, `${formatNumber(s.total_transactions || 0)} transactions`],
      ["Licences", `${formatNumber(s.trial_institutions || 0)} trial`, `${formatNumber(s.expired_licences || 0)} expired · ${formatNumber(s.lifetime_institutions || 0)} lifetime`],
      ["Recorded revenue", formatINR(s.recorded_revenue || 0), `${formatNumber(s.total_users || 0)} user accounts`],
    ];
    $("#sa-stats").innerHTML = `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">${cards.map(([label, value, sub]) =>
      `<div class="card card-pad"><div class="stat-label">${esc(label)}</div><div class="stat-value money" style="font-size:1.7rem">${esc(value)}</div><div class="text-muted" style="font-size:.78rem;margin-top:.2rem">${esc(sub)}</div></div>`
    ).join("")}</div>`;
  }

  function paintTokens(tokens) {
    const box = $("#sa-tokens");
    if (!tokens.length) {
      box.innerHTML = `<p class="text-muted" style="padding:1.25rem;font-size:.88rem">No activation links yet.</p>`;
      return;
    }
    box.innerHTML = `
      <div class="scroll-x">
        <table class="tbl">
          <thead><tr><th>Created</th><th>Plan</th><th>Limits</th><th>Link expires</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${tokens.map((t) => {
              const used = !!t.used_at;
              const revoked = !!t.revoked_at;
              const expired = !used && !revoked && t.token_expires_at && new Date(t.token_expires_at) <= new Date();
              const status = used ? `<span class="badge badge-muted">Used${t.used_institution_name ? ` · ${esc(t.used_institution_name)}` : ""}</span>`
                : revoked ? `<span class="badge badge-neg">Revoked</span>`
                : expired ? `<span class="badge badge-warn">Expired</span>`
                : `<span class="badge badge-pos">Open</span>`;
              return `<tr data-token="${esc(t.id)}">
                <td class="money" style="font-size:.82rem">${esc(day(t.created_at))}</td>
                <td>${esc(LICENCE_LABEL[t.licence_type] || t.licence_type)}${t.licence_type === "lifetime" ? "" : ` · ${formatNumber(t.duration_days || 0)} days`}</td>
                <td style="font-size:.82rem">${formatNumber(t.max_students)} students · ${formatNumber(t.max_staff)} staff</td>
                <td class="money" style="font-size:.82rem">${esc(t.token_expires_at ? String(t.token_expires_at).slice(0, 16).replace("T", " ") + " UTC" : "—")}</td>
                <td>${status}</td>
                <td style="text-align:right">${!used && !revoked ? `<button class="btn btn-ghost btn-sm" data-act="revoke" style="color:var(--neg)">Revoke</button>` : ""}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
    box.querySelector("tbody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act='revoke']");
      if (!btn) return;
      const tr = e.target.closest("tr[data-token]");
      const id = tr?.dataset.token;
      if (!id) return;
      const ok = await confirmDialog({
        title: "Revoke this activation link?",
        message: "The link stops working right away. You can create a new link any time.",
        confirmText: "Revoke link",
        tone: "danger",
      });
      if (!ok) return;
      setBusy(btn, true, "Revoking…");
      try {
        await rpc("superadmin_revoke_token", { p_token_id: id });
        toast("Link revoked.", "success");
        loadAll();
      } catch (ex) {
        console.error(ex);
        setBusy(btn, false);
        toast(friendlyError(ex), "error");
      }
    });
  }

  function paintInstitutions(list) {
    const box = $("#sa-inst");
    if (!list.length) {
      box.innerHTML = `<p class="text-muted" style="padding:1.25rem;font-size:.88rem">No institutions yet. Create an activation link above.</p>`;
      return;
    }
    box.innerHTML = `
      <div class="scroll-x">
        <table class="tbl">
          <thead><tr><th>Institution</th><th>Admin</th><th>Status</th><th>Licence</th><th>Students</th><th></th></tr></thead>
          <tbody>
            ${list.map((i) => `<tr data-inst="${esc(i.id)}">
              <td>
                <div class="font-medium">${esc(i.name)}</div>
                <div class="text-muted money" style="font-size:.74rem">${esc(i.slug || "")}</div>
              </td>
              <td style="font-size:.82rem">
                <div>${esc(i.admin_name || "—")}</div>
                <div class="text-muted money" style="font-size:.74rem">${esc(i.admin_email || "")}</div>
              </td>
              <td>${statusBadge(i.status)}</td>
              <td style="font-size:.82rem">
                <div>${licenceBadge(i)}</div>
                <div class="text-muted" style="font-size:.74rem;margin-top:.15rem">
                  ${i.licence_expires_at ? `Expires ${esc(day(i.licence_expires_at))}` : i.licence_type === "lifetime" ? "No expiry" : "—"}
                  ${i.licence_max_students ? ` · ${formatNumber(i.licence_max_students)} students` : ""}
                </div>
              </td>
              <td class="money" style="font-size:.82rem">${formatNumber(i.student_count || 0)}</td>
              <td style="text-align:right;white-space:nowrap">
                <button class="btn btn-ghost btn-sm" data-act="licence">Licence</button>
                ${i.licence_type && i.licence_type !== "lifetime" ? `<button class="btn btn-ghost btn-sm" data-act="extend">Extend</button>` : ""}
                <button class="btn btn-ghost btn-sm" data-act="payment">Payment</button>
                ${i.status === "suspended"
                  ? `<button class="btn btn-ghost btn-sm" data-act="activate">Activate</button>`
                  : `<button class="btn btn-ghost btn-sm" data-act="suspend" style="color:var(--neg)">Suspend</button>`}
              </td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
    box.querySelector("tbody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]");
      const tr = e.target.closest("tr[data-inst]");
      if (!btn || !tr) return;
      const inst = list.find((i) => i.id === tr.dataset.inst);
      if (!inst) return;
      const act = btn.dataset.act;
      if (act === "licence") return openLicenceDialog(inst, loadAll);
      if (act === "extend") return openExtendDialog(inst, loadAll);
      if (act === "payment") return openPaymentDialog(inst, loadAll);
      if (act === "suspend") {
        const ok = await confirmDialog({
          title: `Suspend ${inst.name}?`,
          message: "Members keep read access to their data, but no changes can be saved. No data is deleted. You can activate the institution again any time.",
          confirmText: "Suspend institution",
          tone: "danger",
        });
        if (!ok) return;
        setBusy(btn, true, "Suspending…");
        try {
          await rpc("superadmin_suspend_institution", { p_institution_id: inst.id, p_reason: "" });
          toast("Institution suspended.", "success");
          loadAll();
        } catch (ex) {
          console.error(ex);
          setBusy(btn, false);
          toast(friendlyError(ex), "error");
        }
      } else if (act === "activate") {
        setBusy(btn, true, "Activating…");
        try {
          await rpc("superadmin_activate_institution", { p_institution_id: inst.id });
          toast("Institution activated.", "success");
          loadAll();
        } catch (ex) {
          console.error(ex);
          setBusy(btn, false);
          toast(friendlyError(ex), "error");
        }
      }
    });
  }

  await loadAll();
}
