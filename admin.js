(function () {
  "use strict";

  const DEFAULT_ROOM = "0413c5fa843b26816ceb6276";
  const LS_ADMIN = "giftx-admin-v1";
  const LS_COUNTRY = "giftx-country-v1";

  const COUNTRIES = [
    { id: "HK", flag: "🇭🇰", name: "Hong Kong", dial: "+852" },
    { id: "CA", flag: "🇨🇦", name: "Canada", dial: "+1" },
    { id: "US", flag: "🇺🇸", name: "United States", dial: "+1" },
    { id: "FR", flag: "🇫🇷", name: "France", dial: "+33" },
    { id: "GB", flag: "🇬🇧", name: "United Kingdom", dial: "+44" }
  ];

  const $ = (s) => document.querySelector(s);

  function roomFromUrl() {
    const u = new URL(location.href);
    const q = u.searchParams.get("room");
    if (q && /^[a-zA-Z0-9_-]{8,64}$/.test(q)) return q;
    u.searchParams.set("room", DEFAULT_ROOM);
    history.replaceState(null, "", u.pathname + "?" + u.searchParams.toString());
    return DEFAULT_ROOM;
  }

  const ROOM = roomFromUrl();
  const API = `https://mantledb.sh/v2/xmas-fc-${ROOM}/state`;

  let state = null;
  let adminSession = null;

  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function uid(prefix) {
    return prefix + "-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function countryById(id) { return COUNTRIES.find((c) => c.id === id) || COUNTRIES[0]; }

  function fillCountrySelect(sel) {
    sel.innerHTML = COUNTRIES.map((c) =>
      `<option value="${c.id}">${c.flag} ${c.name} (${c.dial})</option>`
    ).join("");
    const saved = localStorage.getItem(LS_COUNTRY) || "HK";
    sel.value = COUNTRIES.some((c) => c.id === saved) ? saved : "HK";
  }

  function bindCountry(sel, dialEl) {
    const sync = () => {
      dialEl.textContent = countryById(sel.value).dial;
      localStorage.setItem(LS_COUNTRY, sel.value);
    };
    sel.addEventListener("change", sync);
    sync();
  }

  function toE164(countryId, national) {
    const c = countryById(countryId);
    let n = String(national || "").replace(/[^\d]/g, "");
    if (c.dial === "+1" && n.length === 11 && n.startsWith("1")) n = n.slice(1);
    if (c.dial === "+852" && n.startsWith("852")) n = n.slice(3);
    if ((c.dial === "+33" || c.dial === "+44") && n.startsWith("0")) n = n.slice(1);
    return c.dial + n;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  async function getState() {
    const res = await fetch(API, { cache: "no-store" });
    if (!res.ok) throw new Error("fetch");
    return res.json();
  }
  async function putState(s) {
    s.updatedAt = Date.now();
    const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(s) });
    if (!res.ok) throw new Error("put");
  }

  function ensureShape(raw) {
    const seed = window.GIFT_SEED || { members: [], items: [] };
    const s = raw && typeof raw === "object" ? raw : {};
    if (!Array.isArray(s.members)) s.members = [];
    if (!Array.isArray(s.items)) s.items = [];
    s.version = 3;
    s.seeded = true;
    if (!("admin" in s)) s.admin = null;
    // merge seed items/photos without wiping claims
    const byId = new Map(s.items.map((i) => [i.id, i]));
    for (const it of seed.items) {
      if (!byId.has(it.id)) {
        s.items.push({
          id: it.id, ownerId: it.ownerId, ownerName: it.ownerName,
          ownerPhone: (seed.members.find((m) => m.id === it.ownerId) || {}).phone || "",
          name: it.name, notes: it.notes || "", link: it.link || "", photo: it.photo || null,
          private: false, claimedBy: null, claimedByPhone: null, claimedAt: null, sharers: [],
          createdAt: Date.now(), updatedAt: Date.now()
        });
      } else {
        const cur = byId.get(it.id);
        if (!cur.photo && it.photo) cur.photo = it.photo;
        if (!Array.isArray(cur.sharers)) cur.sharers = [];
      }
    }
    for (const m of seed.members) {
      if (!s.members.some((x) => x.id === m.id || x.phone === m.phone)) {
        s.members.push({ id: m.id, name: m.name, phone: m.phone, code: null, placeholder: true });
      }
    }
    return s;
  }

  function needsSetup() {
    return !state.admin || !state.admin.phone;
  }

  function showGate() {
    $("#admin-gate").hidden = false;
    $("#admin-main").hidden = true;
    const setup = needsSetup();
    $("#setup-block").hidden = !setup;
    $("#admin-name-field").hidden = !setup;
    $("#gate-title").textContent = setup ? "First-time admin setup" : "Admin login";
    $("#gate-hint").textContent = setup
      ? "Set Francky’s phone and a login code. Admin stays locked to this phone."
      : "Enter the admin phone and login code.";
    $("#btn-admin-enter").textContent = setup ? "Create admin access" : "Enter admin";
  }

  function showMain() {
    $("#admin-gate").hidden = true;
    $("#admin-main").hidden = false;
    $("#admin-who").textContent = `${adminSession.name} · ${adminSession.phone}`;
    $("#back-app").href = `index.html?room=${encodeURIComponent(ROOM)}`;
    renderMembers();
  }

  function renderMembers() {
    const real = state.members.filter((m) => m.code && !m.placeholder && !String(m.phone).includes("-seed-"));
    const box = $("#member-table");
    if (!real.length) {
      box.innerHTML = `<div class="empty">No login members yet. Add phones above.</div>`;
      return;
    }
    box.innerHTML = real.map((m) => {
      const isAdm = state.admin && state.admin.phone === m.phone;
      return `<article class="item" data-id="${escapeHtml(m.id)}">
        <div class="item-top">
          <h3>${escapeHtml(m.name)}${isAdm ? " · admin" : ""}</h3>
          <span class="badge open">${escapeHtml(m.phone)}</span>
        </div>
        <p class="notes">Login code: <strong>${escapeHtml(m.code)}</strong></p>
        <div class="actions">
          <button type="button" class="btn ghost small" data-act="edit">Edit</button>
          ${isAdm ? "" : `<button type="button" class="btn danger small" data-act="remove">Remove</button>`}
        </div>
      </article>`;
    }).join("");
  }

  async function onEnter() {
    const countryId = $("#admin-country").value;
    const phone = toE164(countryId, $("#admin-phone").value);
    const code = ($("#admin-code").value || "").trim();
    const name = ($("#admin-name").value || "Francky").trim() || "Francky";
    if (phone.replace(/\D/g, "").length < 8) { toast("Enter a full phone number"); return; }
    if (!code) { toast("Enter a login code"); return; }

    if (needsSetup()) {
      // create admin
      let m = state.members.find((x) => x.phone === phone);
      if (!m) {
        m = { id: uid("m"), phone, name, code, placeholder: false, countryId };
        state.members.push(m);
      } else {
        m.name = name; m.code = code; m.placeholder = false; m.countryId = countryId;
      }
      state.admin = { phone, name, memberId: m.id, setupAt: Date.now() };
      await putState(state);
      adminSession = { phone, name, memberId: m.id };
      localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
      toast("Admin ready");
      showMain();
      return;
    }

    if (state.admin.phone !== phone) { toast("Not the admin phone for this room"); return; }
    const m = state.members.find((x) => x.phone === phone);
    if (!m || String(m.code) !== code) { toast("Wrong admin login code"); return; }
    adminSession = { phone, name: m.name, memberId: m.id };
    localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
    showMain();
  }

  async function saveMember() {
    const countryId = $("#mem-country").value;
    const phone = toE164(countryId, $("#mem-phone").value);
    const name = ($("#mem-name").value || "").trim();
    const code = ($("#mem-code").value || "").trim();
    const editId = $("#edit-member-id").value;
    if (phone.replace(/\D/g, "").length < 8) { toast("Enter a full phone number"); return; }
    if (!name) { toast("Enter a display name"); return; }
    if (!code) { toast("Enter a login code"); return; }

    // refresh
    state = ensureShape(await getState());
    if (!state.admin || state.admin.phone !== adminSession.phone) { toast("Admin session expired"); showGate(); return; }

    let m = editId ? state.members.find((x) => x.id === editId) : null;
    if (!m) m = state.members.find((x) => x.phone === phone);
    if (!m) {
      m = { id: uid("m"), phone, name, code, placeholder: false, countryId };
      state.members.push(m);
    } else {
      // prevent stealing admin phone onto another row incorrectly
      m.phone = phone; m.name = name; m.code = code; m.placeholder = false; m.countryId = countryId;
    }
    if (state.admin.phone === phone) state.admin.name = name;
    await putState(state);
    resetForm();
    renderMembers();
    toast("Member saved");
  }

  function resetForm() {
    $("#edit-member-id").value = "";
    $("#mem-phone").value = "";
    $("#mem-name").value = "";
    $("#mem-code").value = "";
  }

  async function removeMember(id) {
    state = ensureShape(await getState());
    const m = state.members.find((x) => x.id === id);
    if (!m) return;
    if (state.admin && state.admin.phone === m.phone) { toast("Can’t remove the admin"); return; }
    if (!confirm(`Remove ${m.name}?`)) return;
    state.members = state.members.filter((x) => x.id !== id);
    await putState(state);
    renderMembers();
    toast("Removed");
  }

  async function boot() {
    fillCountrySelect($("#admin-country"));
    fillCountrySelect($("#mem-country"));
    bindCountry($("#admin-country"), $("#admin-dial"));
    bindCountry($("#mem-country"), $("#mem-dial"));
    $("#back-app").href = `index.html?room=${encodeURIComponent(ROOM)}`;

    $("#btn-admin-enter").addEventListener("click", onEnter);
    $("#btn-save-member").addEventListener("click", saveMember);
    $("#btn-reset-member").addEventListener("click", resetForm);
    $("#btn-admin-logout").addEventListener("click", () => {
      localStorage.removeItem(LS_ADMIN + ":" + ROOM);
      adminSession = null;
      showGate();
    });
    $("#member-table").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const id = btn.closest("[data-id]")?.dataset.id;
      if (!id) return;
      if (btn.dataset.act === "remove") removeMember(id);
      if (btn.dataset.act === "edit") {
        const m = state.members.find((x) => x.id === id);
        if (!m) return;
        $("#edit-member-id").value = m.id;
        $("#mem-name").value = m.name;
        $("#mem-code").value = m.code || "";
        // try parse country from phone
        let cid = m.countryId || "HK";
        if (m.phone.startsWith("+1")) cid = m.countryId === "US" ? "US" : "CA";
        if (m.phone.startsWith("+852")) cid = "HK";
        if (m.phone.startsWith("+33")) cid = "FR";
        if (m.phone.startsWith("+44")) cid = "GB";
        $("#mem-country").value = cid;
        $("#mem-country").dispatchEvent(new Event("change"));
        const dial = countryById(cid).dial;
        $("#mem-phone").value = m.phone.startsWith(dial) ? m.phone.slice(dial.length) : m.phone.replace(/^\+\d+/, "");
      }
    });

    try {
      state = ensureShape(await getState());
      await putState(state); // persist photo migration
    } catch (e) {
      toast("Could not load room data");
      state = ensureShape({});
    }

    try {
      const saved = JSON.parse(localStorage.getItem(LS_ADMIN + ":" + ROOM) || "null");
      if (saved && state.admin && saved.phone === state.admin.phone) {
        adminSession = saved;
        showMain();
        return;
      }
    } catch (_) {}
    showGate();
  }

  boot();
})();
