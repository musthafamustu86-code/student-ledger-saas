// Settings (institution admin only): institution profile, ledger settings, logo,
// and staff access. All writes go through server functions that check the admin role.
import { supabase, rpc, fail, mapMember } from "./db.js";
import { esc, formatNumber, fmtDate } from "./utils.js";
import {
  icon, toast, openModal, confirmDialog, setBusy, friendlyError, errorState, skeletonLines, emptyState,
} from "./ui.js";
import { state } from "./state.js";

const TIMEZONES = [
  "Asia/Kolkata", "Asia/Dubai", "Asia/Karachi", "Asia/Dhaka", "Asia/Singapore",
  "Asia/Riyadh", "Europe/London", "America/New_York", "UTC",
];

const INST_TYPES = [
  ["school", "School"],
  ["college", "College"],
  ["academy", "Academy / Tuition centre"],
  ["other", "Other"],
];

const PERMS = [
  ["register_students", "Add and edit students"],
  ["record_transactions", "Record deposits and withdrawals"],
  ["export_reports", "View and export reports"],
];

const LICENCE_LABEL = {
  trial: "Free trial", monthly: "Monthly plan", yearly: "Yearly plan",
  lifetime: "Lifetime licence", custom: "Custom licence",
};

const refresh = () => window.dispatchEvent(new CustomEvent("ledger:refresh"));

// ---- Logo: shrink in the browser before upload (bucket limit is 300 KB) -------------
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read that image.")); };
    img.src = url;
  });
}

async function compressLogo(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
    throw new Error("Choose a PNG, JPEG or WebP image.");
  }
  const img = await loadImage(file);
  const MAX_BYTES = 300 * 1024;
  for (const maxDim of [512, 384, 288, 200]) {
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.9, 0.8, 0.7, 0.6, 0.5]) {
      const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", q));
      if (blob && blob.size <= MAX_BYTES) return blob;
    }
  }
  throw new Error("That image is too large even after shrinking. Use a smaller image.");
}

async function uploadLogo(file, btn) {
  setBusy(btn, true, "Uploading…");
  try {
    const blob = await compressLogo(file);
    const instId = state.institution.id;
    const path = `logos/${instId}/logo-${Date.now()}.jpg`;
    const up = await supabase.storage.from("logos").upload(path, blob, {
      upsert: true, contentType: "image/jpeg", cacheControl: "3600",
    });
    if (up.error) throw fail(up.error);
    const pub = supabase.storage.from("logos").getPublicUrl(path);
    const url = pub?.data?.publicUrl || "";
    if (!url) throw new Error("Could not get the logo link.");
    await rpc("set_institution_logo", { p_institution: instId, p_url: url });
    // Best effort: remove the previous logo file from our own folder.
    const old = state.settings?.logoUrl || "";
    const marker = "/object/public/logos/";
    const idx = old.indexOf(marker);
    if (idx >= 0) {
      const oldPath = decodeURIComponent(old.slice(idx + marker.length).split("?")[0]);
      if (oldPath.startsWith(`logos/${instId}/`)) {
        supabase.storage.from("logos").remove([oldPath]).catch(() => {});
      }
    }
    toast("Logo saved.", "success");
    refresh();
  } catch (e) {
    console.error(e);
    setBusy(btn, false);
    toast(friendlyError(e), "error");
  }
}

async function removeLogo(btn) {
  const ok = await confirmDialog({
    title: "Remove the logo?",
    message: "The institution name will be shown as a letter mark instead.",
    confirmText: "Remove logo",
    tone: "danger",
  });
  if (!ok) return;
  setBusy(btn, true, "Removing…");
  try {
    await rpc("set_institution_logo", { p_institution: state.institution.id, p_url: "" });
    toast("Logo removed.", "success");
    refresh();
  } catch (e) {
    console.error(e);
    setBusy(btn, false);
    toast(friendlyError(e), "error");
  }
}

// ---- Staff list ----------------------------------------------------------------------
async function loadStaff() {
  const { data, error } = await supabase
    .from("institution_members")
    .select("id,user_id,role,permissions,status,created_at,profiles(full_name,email)")
    .eq("institution_id", state.institution.id)
    .order("created_at", { ascending: true });
  if (error) throw fail(error);
  return (data || []).map(mapMember);
}

function openPermissionsDialog(member, onSaved) {
  const perms = member.permissions || {};
  const { el, close } = openModal(`
    <form id="perm-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Access for ${esc(member.name || member.email)}</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <p class="text-muted" style="font-size:.86rem;margin-bottom:.8rem">Choose what this staff member can do.</p>
      <div class="space-y-3">
        ${PERMS.map(([key, label]) => `<label class="flex items-center gap-2" style="font-size:.9rem">
          <input type="checkbox" data-perm="${key}" ${perms[key] ? "checked" : ""} /> ${esc(label)}
        </label>`).join("")}
      </div>
      <p class="field-error" id="perm-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="perm-save">Save access</button>
      </div>
    </form>`);
  el.querySelector("#perm-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = el.querySelector("#perm-err");
    err.textContent = "";
    const next = {};
    PERMS.forEach(([key]) => { next[key] = el.querySelector(`[data-perm="${key}"]`).checked; });
    const btn = el.querySelector("#perm-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("set_member_permissions", { p_member_id: member.id, p_permissions: next });
      close();
      toast("Access updated.", "success");
      onSaved?.();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });
}

function openAddStaffDialog(onAdded) {
  const { el, close } = openModal(`
    <form id="add-staff-form" novalidate>
      <div class="flex items-start justify-between" style="margin-bottom:.6rem">
        <h3 class="modal-title">Add staff member</h3>
        <button type="button" class="icon-btn" data-close aria-label="Close">${icon("x")}</button>
      </div>
      <p class="text-muted" style="font-size:.86rem;margin-bottom:1rem">
        Ask the staff member to create an account on the sign-in page first. Then add their email here.
      </p>
      <div>
        <label class="label" for="as-email">Staff email *</label>
        <input id="as-email" class="input" type="email" autocomplete="off" maxlength="160" placeholder="name@example.com" />
      </div>
      <div class="space-y-3" style="margin-top:1rem">
        <div class="label">What can they do?</div>
        ${PERMS.map(([key, label]) => `<label class="flex items-center gap-2" style="font-size:.9rem">
          <input type="checkbox" data-perm="${key}" ${key === "export_reports" ? "checked" : ""} /> ${esc(label)}
        </label>`).join("")}
      </div>
      <p class="field-error" id="as-err" role="alert" style="margin-top:.7rem"></p>
      <div class="flex gap-2 justify-end" style="margin-top:1.1rem">
        <button type="button" class="btn btn-ghost" data-close>Cancel</button>
        <button type="submit" class="btn btn-primary" id="as-save">Add staff</button>
      </div>
    </form>`);
  el.querySelector("#add-staff-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = el.querySelector("#as-err");
    err.textContent = "";
    const email = el.querySelector("#as-email").value.trim();
    if (!email) { err.textContent = "Enter the staff email address."; return; }
    const permissions = {};
    PERMS.forEach(([key]) => { permissions[key] = el.querySelector(`[data-perm="${key}"]`).checked; });
    const btn = el.querySelector("#as-save");
    setBusy(btn, true, "Adding…");
    try {
      await rpc("add_staff", {
        p_institution: state.institution.id, p_email: email, p_role: "staff", p_permissions: permissions,
      });
      close();
      toast("Staff member added.", "success");
      onAdded?.();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });
}

export async function render(root, ctx) {
  if (state.role !== "admin") {
    root.innerHTML = errorState("Only an institution admin can open Settings.");
    return;
  }

  const inst = state.institution;
  const set = state.settings || {};
  const lic = state.licence;
  const classesText = Array.isArray(set.classes) ? set.classes.join(", ") : "";

  root.innerHTML = `
    <div class="flex items-end justify-between gap-3 flex-wrap" style="margin-bottom:1.1rem">
      <div>
        <h1 class="page-title">Settings</h1>
        <p class="text-muted" style="font-size:.85rem">Manage your institution profile, ledger settings, logo and staff access.</p>
      </div>
    </div>

    <div class="grid gap-4 lg:grid-cols-2">
      <div class="card card-pad" data-reveal>
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600;margin-bottom:.9rem">Institution profile</h2>
        <form id="profile-form" novalidate class="space-y-4">
          <div>
            <label class="label" for="p-name">Institution name *</label>
            <input id="p-name" class="input" maxlength="160" value="${esc(inst.name || "")}" />
          </div>
          <div>
            <label class="label" for="p-type">Type</label>
            <select id="p-type" class="input">
              ${INST_TYPES.map(([v, l]) => `<option value="${v}" ${(inst.instType || "school") === v ? "selected" : ""}>${esc(l)}</option>`).join("")}
            </select>
          </div>
          <div>
            <label class="label" for="p-address">Address</label>
            <input id="p-address" class="input" maxlength="500" value="${esc(inst.address || "")}" />
          </div>
          <div class="grid sm:grid-cols-2 gap-4">
            <div><label class="label" for="p-phone">Phone</label><input id="p-phone" class="input" maxlength="30" value="${esc(inst.phone || "")}" /></div>
            <div><label class="label" for="p-email">Email</label><input id="p-email" class="input" type="email" maxlength="160" value="${esc(inst.email || "")}" /></div>
          </div>
          <p class="field-error" id="profile-err" role="alert"></p>
          <div class="flex justify-end"><button class="btn btn-primary" id="profile-save" type="submit">Save profile</button></div>
        </form>
      </div>

      <div class="card card-pad" data-reveal>
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600;margin-bottom:.9rem">Ledger settings</h2>
        <form id="settings-form" novalidate class="space-y-4">
          <div class="grid sm:grid-cols-2 gap-4">
            <div>
              <label class="label" for="s-year">Academic year</label>
              <input id="s-year" class="input" maxlength="40" placeholder="e.g. 2026-27" value="${esc(set.academicYear || "")}" />
            </div>
            <div>
              <label class="label" for="s-prefix">Student ID prefix</label>
              <input id="s-prefix" class="input money" maxlength="6" value="${esc(set.idPrefix || "SA")}" />
              <p class="field-hint">2 to 6 letters or digits. New IDs look like ${esc(set.idPrefix || "SA")}-001.</p>
            </div>
          </div>
          <div>
            <label class="label" for="s-classes">Classes (comma separated)</label>
            <input id="s-classes" class="input" placeholder="Nursery, LKG, UKG, 1, 2" value="${esc(classesText)}" />
          </div>
          <div class="grid sm:grid-cols-2 gap-4">
            <div><label class="label" for="s-currency">Currency code</label><input id="s-currency" class="input money" maxlength="3" value="${esc(set.currency || "INR")}" /></div>
            <div>
              <label class="label" for="s-tz">Time zone</label>
              <select id="s-tz" class="input">
                ${[...new Set([set.timezone || "Asia/Kolkata", ...TIMEZONES])].map((tz) => `<option value="${esc(tz)}" ${(set.timezone || "Asia/Kolkata") === tz ? "selected" : ""}>${esc(tz)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div>
            <label class="label" for="s-footer">Report footer</label>
            <input id="s-footer" class="input" maxlength="300" value="${esc(set.reportFooter || "")}" placeholder="Shown at the bottom of printed reports" />
          </div>
          <p class="field-error" id="settings-err" role="alert"></p>
          <div class="flex justify-end"><button class="btn btn-primary" id="settings-save" type="submit">Save settings</button></div>
        </form>
      </div>

      <div class="card card-pad" data-reveal>
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600;margin-bottom:.9rem">Logo</h2>
        <div class="flex items-center gap-4 flex-wrap">
          <div class="brand-mark has-logo" style="width:4.5rem;height:4.5rem;border-radius:1.2rem;overflow:hidden;display:grid;place-items:center;background:var(--accent-soft)">
            ${set.logoUrl ? `<img src="${esc(set.logoUrl)}" alt="Institution logo" style="width:100%;height:100%;object-fit:contain" />` : `<span style="font-weight:600;font-size:1.4rem;color:var(--accent)">${esc((inst.name || "S").trim()[0].toUpperCase())}</span>`}
          </div>
          <div style="flex:1;min-width:12rem">
            <label class="label" for="logo-file">Choose an image</label>
            <input id="logo-file" type="file" accept="image/png,image/jpeg,image/webp" class="input" />
            <p class="field-hint">PNG, JPEG or WebP. Large images are shrunk in your browser (max 300 KB).</p>
          </div>
        </div>
        <div class="flex gap-2 flex-wrap" style="margin-top:1rem">
          <button class="btn btn-primary" id="logo-upload" type="button" disabled>${icon("upload", "w-4 h-4")} Upload logo</button>
          ${set.logoUrl ? `<button class="btn btn-ghost" id="logo-remove" type="button" style="color:var(--neg)">Remove logo</button>` : ""}
        </div>
      </div>

      <div class="card card-pad" data-reveal>
        <h2 class="font-display" style="font-size:1.15rem;font-weight:600;margin-bottom:.9rem">Licence</h2>
        <dl class="grid sm:grid-cols-2 gap-x-6 gap-y-3" style="font-size:.9rem">
          <div><dt class="stat-label">Plan</dt><dd>${esc(LICENCE_LABEL[lic?.type] || lic?.type || "—")}</dd></div>
          <div><dt class="stat-label">Institution status</dt><dd>${esc(inst.status || "—")}</dd></div>
          <div><dt class="stat-label">Expires</dt><dd>${lic ? (lic.type === "lifetime" || !lic.expires_at ? "No expiry" : esc(fmtDate(String(lic.expires_at).slice(0, 10)))) : "—"}</dd></div>
          <div><dt class="stat-label">Limits</dt><dd>${lic ? `${formatNumber(lic.max_students)} students · ${formatNumber(lic.max_staff)} staff` : "—"}</dd></div>
        </dl>
        <p class="field-hint" style="margin-top:.8rem">To renew or change your plan, contact your provider. Your data is never deleted when a licence expires.</p>
      </div>
    </div>

    <div class="card" style="margin-top:1rem" data-reveal>
      <div class="flex items-center justify-between gap-3 flex-wrap" style="padding:1rem 1.25rem;border-bottom:1px solid var(--line)">
        <div>
          <h2 class="font-display" style="font-size:1.15rem;font-weight:600">Staff access</h2>
          <p class="text-muted" style="font-size:.82rem;margin-top:.2rem">Add staff by email. Each staff member can only do what you allow.</p>
        </div>
        <button class="btn btn-primary" id="staff-add" type="button">${icon("plus", "w-4 h-4")} Add staff</button>
      </div>
      <div id="staff-list">${skeletonLines(3, "3rem")}</div>
    </div>`;

  const $ = (s) => root.querySelector(s);

  // ---- Profile form
  $("#profile-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#profile-err");
    err.textContent = "";
    const name = $("#p-name").value.trim();
    if (!name) { err.textContent = "Institution name is required."; return; }
    const email = $("#p-email").value.trim();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = "Enter a valid email address."; return; }
    const btn = $("#profile-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("update_institution_profile", {
        p_institution: inst.id,
        p_fields: { name, inst_type: $("#p-type").value, address: $("#p-address").value.trim(), phone: $("#p-phone").value.trim(), email },
      });
      toast("Profile saved.", "success");
      refresh();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });

  // ---- Settings form
  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#settings-err");
    err.textContent = "";
    const prefix = $("#s-prefix").value.trim().toUpperCase();
    const currency = $("#s-currency").value.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,6}$/.test(prefix)) { err.textContent = "Student ID prefix must be 2 to 6 letters or digits."; return; }
    if (!/^[A-Z]{3}$/.test(currency)) { err.textContent = "Currency must be a 3-letter code (for example INR)."; return; }
    const classes = $("#s-classes").value.split(",").map((c) => c.trim()).filter(Boolean);
    const btn = $("#settings-save");
    setBusy(btn, true, "Saving…");
    try {
      await rpc("update_institution_settings", {
        p_institution: inst.id,
        p_fields: {
          academic_year: $("#s-year").value.trim(),
          classes,
          currency,
          timezone: $("#s-tz").value,
          report_footer: $("#s-footer").value.trim(),
          id_prefix: prefix,
        },
      });
      toast("Settings saved.", "success");
      refresh();
    } catch (ex) {
      console.error(ex);
      setBusy(btn, false);
      err.textContent = friendlyError(ex);
    }
  });

  // ---- Logo
  const fileInput = $("#logo-file");
  const uploadBtn = $("#logo-upload");
  fileInput.addEventListener("change", () => {
    uploadBtn.disabled = !fileInput.files[0];
  });
  uploadBtn.addEventListener("click", () => {
    const f = fileInput.files[0];
    if (!f) { toast("Choose an image first.", "error"); return; }
    uploadLogo(f, uploadBtn);
  });
  $("#logo-remove")?.addEventListener("click", (e) => removeLogo(e.currentTarget));

  // ---- Staff
  const staffBox = $("#staff-list");
  async function paintStaff() {
    let list;
    try {
      list = await loadStaff();
    } catch (e) {
      if (!ctx.alive()) return;
      console.error(e);
      staffBox.innerHTML = `<div style="padding:1rem">${errorState(friendlyError(e))}</div>`;
      staffBox.querySelector("[data-retry]")?.addEventListener("click", paintStaff);
      return;
    }
    if (!ctx.alive()) return;
    if (!list.length) {
      staffBox.innerHTML = emptyState({ iconName: "users", title: "No members yet", text: "Add staff by email to give them access." });
      return;
    }
    staffBox.innerHTML = `
      <div class="scroll-x">
        <table class="tbl">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Access</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${list.map((m) => {
              const isStaff = m.role === "staff";
              const p = m.permissions || {};
              const permText = isStaff
                ? PERMS.filter(([k]) => p[k]).map(([, l]) => l).join(", ") || "View only"
                : "Full access";
              return `<tr data-member="${esc(m.id)}">
                <td>${esc(m.name || "—")}</td>
                <td class="money" style="font-size:.82rem">${esc(m.email || "—")}</td>
                <td><span class="badge badge-muted">${isStaff ? "Staff" : "Admin"}</span></td>
                <td style="font-size:.82rem;max-width:18rem">${esc(permText)}</td>
                <td><span class="badge ${m.status === "active" ? "badge-pos" : "badge-neg"}">${m.status === "active" ? "Active" : "Disabled"}</span></td>
                <td style="text-align:right;white-space:nowrap">
                  ${isStaff ? `<button class="btn btn-ghost btn-sm" data-act="perms">Access</button>
                  <button class="btn btn-ghost btn-sm" data-act="status" style="${m.status === "active" ? "color:var(--neg)" : ""}">${m.status === "active" ? "Disable" : "Enable"}</button>` : ""}
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
    staffBox.querySelector("tbody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]");
      const tr = e.target.closest("tr[data-member]");
      if (!btn || !tr) return;
      const member = list.find((m) => m.id === tr.dataset.member);
      if (!member) return;
      if (btn.dataset.act === "perms") {
        openPermissionsDialog(member, paintStaff);
      } else if (btn.dataset.act === "status") {
        const next = member.status === "active" ? "disabled" : "active";
        if (next === "disabled") {
          const ok = await confirmDialog({
            title: `Disable ${member.name || member.email}?`,
            message: "They will lose access to this institution right away. You can enable them again any time.",
            confirmText: "Disable access",
            tone: "danger",
          });
          if (!ok) return;
        }
        setBusy(btn, true, "Saving…");
        try {
          await rpc("set_member_status", { p_member_id: member.id, p_status: next });
          toast(next === "active" ? "Staff member enabled." : "Staff member disabled.", "success");
          paintStaff();
        } catch (ex) {
          console.error(ex);
          setBusy(btn, false);
          toast(friendlyError(ex), "error");
        }
      }
    });
  }

  $("#staff-add").addEventListener("click", () => openAddStaffDialog(paintStaff));
  paintStaff();
}
