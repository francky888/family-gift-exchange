(function () {
  "use strict";

  const DEFAULT_ROOM = "0413c5fa843b26816ceb6276";
  const POLL_MS = 2000;
  const LS_USER = "giftx-user-v2";
  const LS_STATE = "giftx-state-v1";
  const LS_COUNTRY = "giftx-country-v1";

  const COUNTRIES = [
    { id: "HK", flag: "🇭🇰", name: "Hong Kong", dial: "+852" },
    { id: "CA", flag: "🇨🇦", name: "Canada", dial: "+1" },
    { id: "US", flag: "🇺🇸", name: "United States", dial: "+1" },
    { id: "FR", flag: "🇫🇷", name: "France", dial: "+33" },
    { id: "GB", flag: "🇬🇧", name: "United Kingdom", dial: "+44" }
  ];

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  function roomFromUrl() {
    const u = new URL(location.href);
    const q = u.searchParams.get("room");
    if (q && /^[a-zA-Z0-9_-]{8,64}$/.test(q)) return q;
    u.searchParams.set("room", DEFAULT_ROOM);
    history.replaceState(null, "", u.pathname + "?" + u.searchParams.toString() + u.hash);
    return DEFAULT_ROOM;
  }

  const ROOM = roomFromUrl();
  const API = `https://mantledb.sh/v2/xmas-fc-${ROOM}/state`;

  let user = null;
  let state = null;
  let pendingPhoto = null;
  let pollTimer = null;
  let writing = false;
  let selectedPersonKey = null;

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

  function fillCountrySelect(sel, preferredId) {
    sel.innerHTML = COUNTRIES.map((c) =>
      `<option value="${c.id}">${c.flag} ${c.name} (${c.dial})</option>`
    ).join("");
    const saved = preferredId || localStorage.getItem(LS_COUNTRY) || "HK";
    sel.value = COUNTRIES.some((c) => c.id === saved) ? saved : "HK";
  }

  function countryById(id) {
    return COUNTRIES.find((c) => c.id === id) || COUNTRIES[0];
  }

  function bindCountry(sel, dialEl) {
    const sync = () => {
      const c = countryById(sel.value);
      dialEl.textContent = c.dial;
      localStorage.setItem(LS_COUNTRY, c.id);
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

  function shareUrl() {
    const u = new URL(location.href);
    u.hash = "";
    u.search = "";
    u.searchParams.set("room", ROOM);
    return u.origin + u.pathname.replace(/admin\.html$/, "index.html") + "?" + u.searchParams.toString();
  }

  function photoSrc(photo) {
    if (!photo) return null;
    return photo;
  }

  function buildSeedState() {
    const seed = window.GIFT_SEED || { members: [], items: [] };
    const now = Date.now();
    return {
      version: 3,
      seeded: true,
      admin: null,
      members: seed.members.map((m) => ({
        id: m.id,
        name: m.name,
        phone: m.phone,
        code: m.code || null,
        placeholder: !!m.placeholder,
        countryId: m.phone && m.phone.startsWith("+852") ? "HK" : "CA"
      })),
      items: seed.items.map((it) => ({
        id: it.id,
        ownerId: it.ownerId,
        ownerName: it.ownerName,
        ownerPhone: (seed.members.find((m) => m.id === it.ownerId) || {}).phone || "",
        name: it.name,
        notes: it.notes || "",
        link: it.link || "",
        photo: it.photo || null,
        private: !!it.private,
        claimedBy: null,
        claimedByPhone: null,
        claimedAt: null,
        sharers: [],
        createdAt: now,
        updatedAt: now
      })),
      updatedAt: now
    };
  }

  function migrateState(raw) {
    if (!raw || typeof raw !== "object") return buildSeedState();
    const seed = buildSeedState();
    const s = {
      version: 3,
      seeded: true,
      admin: raw.admin || null,
      members: Array.isArray(raw.members) ? raw.members.map((m) => ({ ...m })) : [],
      items: Array.isArray(raw.items) ? raw.items.map((i) => ({ ...i })) : [],
      updatedAt: raw.updatedAt || Date.now()
    };

    // keep seed list owners / items without wiping live claims
    for (const m of seed.members) {
      if (!s.members.some((x) => x.id === m.id || x.phone === m.phone)) s.members.push({ ...m });
    }
    const byId = new Map(s.items.map((i) => [i.id, i]));
    for (const it of seed.items) {
      if (!byId.has(it.id)) {
        s.items.push({ ...it });
      } else {
        const cur = byId.get(it.id);
        // attach seed photos if missing; never clear live claims/sharers/private
        if (!cur.photo && it.photo) cur.photo = it.photo;
        if (!cur.link && it.link) cur.link = it.link;
        if (typeof cur.private !== "boolean") cur.private = false;
        if (!Array.isArray(cur.sharers)) cur.sharers = [];
        if (!("claimedBy" in cur)) cur.claimedBy = null;
        if (!("claimedByPhone" in cur)) cur.claimedByPhone = null;
        if (!("claimedAt" in cur)) cur.claimedAt = null;
      }
    }
    for (const it of s.items) {
      if (!Array.isArray(it.sharers)) it.sharers = [];
      if (typeof it.private !== "boolean") it.private = false;
      if (!("photo" in it)) it.photo = null;
    }
    for (const m of s.members) {
      if (!("code" in m)) m.code = m.code || null;
      if (!("placeholder" in m)) m.placeholder = !!(m.phone && String(m.phone).includes("-seed-"));
    }
    return s;
  }

  function saveLocal() {
    try { localStorage.setItem(LS_STATE + ":" + ROOM, JSON.stringify(state)); } catch (_) {}
  }
  function loadLocal() {
    try { return JSON.parse(localStorage.getItem(LS_STATE + ":" + ROOM) || "null"); } catch (_) { return null; }
  }

  async function fetchRemote() {
    const res = await fetch(API, { cache: "no-store" });
    if (!res.ok) throw new Error("fetch " + res.status);
    return res.json();
  }
  async function putRemote(next) {
    const res = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next)
    });
    if (!res.ok) throw new Error("put " + res.status);
  }

  async function initState() {
    let remote = null, local = loadLocal();
    try { remote = await fetchRemote(); } catch (_) { remote = null; }
    if (remote && remote.seeded) state = migrateState(remote);
    else if (local && local.seeded) state = migrateState(local);
    else state = buildSeedState();
    if (remote && local && remote.updatedAt && local.updatedAt && local.updatedAt > remote.updatedAt) {
      // prefer remote for multi-device truth unless local is newer migration — still migrate remote first then overlay photos only
      state = migrateState(remote);
    }
    state = migrateState(state);
    saveLocal();
    try { await putRemote(state); } catch (_) {}
  }

  async function mutate(mutator, { retries = 4 } = {}) {
    writing = true;
    setSync("Saving…");
    for (let i = 0; i < retries; i++) {
      try {
        let base;
        try { base = migrateState(await fetchRemote()); } catch (_) { base = structuredClone(state); }
        const next = mutator(structuredClone(base));
        if (next === false) { writing = false; setSync("Up to date"); return false; }
        next.updatedAt = Date.now();
        await putRemote(next);
        try { state = migrateState(await fetchRemote()); } catch (_) { state = next; }
        saveLocal();
        writing = false;
        setSync("Up to date");
        render();
        return true;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 120 + i * 100));
      }
    }
    const next = mutator(structuredClone(state));
    if (next !== false) { next.updatedAt = Date.now(); state = next; saveLocal(); render(); }
    writing = false;
    setSync("Saved on this phone (sync pending)");
    return true;
  }

  function setSync(t) { const el = $("#sync-status"); if (el) el.textContent = t; }

  function compressImage(file, maxSide = 720, quality = 0.55) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve(null);
      if (file.size > 8 * 1024 * 1024) return reject(new Error("Photo too large (max 8MB)"));
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        let data = canvas.toDataURL("image/jpeg", quality);
        let q = quality;
        while (data.length > 60000 && q > 0.35) { q -= 0.08; data = canvas.toDataURL("image/jpeg", q); }
        resolve(data);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read photo")); };
      img.src = url;
    });
  }

  function registeredMembers() {
    return (state.members || []).filter((m) => m.code && m.phone && !m.placeholder && !String(m.phone).includes("-seed-"));
  }

  function gateEnabled() {
    return registeredMembers().length > 0 || !!(state.admin && state.admin.phone);
  }

  function isOwner(item) {
    if (!user) return false;
    if (item.ownerPhone && user.phone && item.ownerPhone === user.phone) return true;
    if (item.ownerId && user.memberId && item.ownerId === user.memberId) return true;
    return false;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function participants(item) {
    const list = [];
    if (item.claimedBy && item.claimedByPhone) list.push({ name: item.claimedBy, phone: item.claimedByPhone });
    for (const s of item.sharers || []) {
      if (!list.some((x) => x.phone === s.phone)) list.push(s);
    }
    return list;
  }

  function isTaken(item) {
    return !!(item.claimedBy || (item.sharers && item.sharers.length));
  }

  function statusLabel(item) {
    const parts = participants(item);
    if (!parts.length) return { cls: "open", text: "Available" };
    if ((item.sharers || []).length) {
      return { cls: "shared", text: "Shared · " + parts.map((p) => p.name).join(", ") };
    }
    return { cls: "taken", text: "Taken · " + parts[0].name };
  }

  function renderMyItems() {
    const box = $("#my-items");
    const mine = state.items.filter((it) => isOwner(it));
    if (!mine.length) {
      box.innerHTML = `<div class="empty">Add your first wish above — public or private.</div>`;
      return;
    }
    box.innerHTML = mine.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((it) => {
      const src = photoSrc(it.photo);
      return `<article class="item ${it.private ? "private-own" : ""}" data-id="${escapeHtml(it.id)}">
        <div class="item-top">
          <h3>${escapeHtml(it.name)}</h3>
          ${it.private ? `<span class="badge private">Private</span>` : `<span class="badge open">On your list</span>`}
        </div>
        ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
        ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
        ${src ? `<img class="thumb" src="${escapeHtml(src)}" alt="" />` : ""}
        <div class="actions">
          <button type="button" class="btn ghost small" data-act="edit">Edit</button>
          <button type="button" class="btn ghost small" data-act="toggle-private">${it.private ? "Make public" : "Make private"}</button>
          <button type="button" class="btn danger small" data-act="delete">Remove</button>
        </div>
      </article>`;
    }).join("");
  }

  function ownerGroups() {
    const byOwner = new Map();
    for (const it of state.items) {
      const key = it.ownerId || it.ownerPhone || it.ownerName;
      if (!byOwner.has(key)) byOwner.set(key, { key, ownerId: it.ownerId, ownerName: it.ownerName, ownerPhone: it.ownerPhone, items: [] });
      byOwner.get(key).items.push(it);
    }
    for (const m of state.members) {
      if (![...byOwner.values()].some((g) => g.ownerId === m.id || g.ownerPhone === m.phone)) {
        byOwner.set(m.id, { key: m.id, ownerId: m.id, ownerName: m.name, ownerPhone: m.phone, items: [] });
      }
    }
    return [...byOwner.values()].sort((a, b) => a.ownerName.localeCompare(b.ownerName));
  }

  function renderPersonPicker() {
    const box = $("#person-picker");
    const groups = ownerGroups();
    if (!groups.length) {
      box.innerHTML = `<div class="empty">No lists yet.</div>`;
      return;
    }
    box.innerHTML = groups.map((g) => {
      const mine = user && ((g.ownerPhone && g.ownerPhone === user.phone) || (g.ownerId && g.ownerId === user.memberId));
      const pub = g.items.filter((i) => !i.private);
      const priv = g.items.filter((i) => i.private).length;
      const open = pub.filter((i) => !isTaken(i)).length;
      const summary = mine
        ? `${g.items.length} wish${g.items.length === 1 ? "" : "es"} (your list)`
        : `${open} available · ${pub.length - open} claimed/shared${priv ? ` · ${priv} private` : ""}`;
      return `<button type="button" class="person-btn" data-person="${escapeHtml(g.key)}">
        <strong>${escapeHtml(g.ownerName)}${mine ? " (you)" : ""}</strong>
        <span>${escapeHtml(summary)}</span>
      </button>`;
    }).join("");
  }

  function renderPersonList(key) {
    const g = ownerGroups().find((x) => x.key === key);
    const body = $("#person-list-body");
    if (!g) {
      body.innerHTML = `<div class="empty">Person not found.</div>`;
      return;
    }
    const mine = user && ((g.ownerPhone && g.ownerPhone === user.phone) || (g.ownerId && g.ownerId === user.memberId));
    if (mine) {
      body.innerHTML = `<article class="card person-card">
        <h2>${escapeHtml(g.ownerName)} <span class="muted">(you)</span></h2>
        <p class="count">Open <strong>My list</strong> to edit. Claim/share status is hidden so gifts stay a surprise.</p>
      </article>`;
      return;
    }
    const publicItems = g.items.filter((i) => !i.private);
    const privateCount = g.items.filter((i) => i.private).length;
    let html = `<article class="card person-card"><h2>${escapeHtml(g.ownerName)}</h2>
      <p class="count">${publicItems.filter((i)=>!isTaken(i)).length} available · ${publicItems.filter(isTaken).length} claimed/shared${privateCount ? ` · ${privateCount} private` : ""}</p><div class="items">`;
    if (!publicItems.length && !privateCount) html += `<div class="empty">No wishes yet.</div>`;
    html += publicItems.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0)).map((it) => {
      const st = statusLabel(it);
      const parts = participants(it);
      const iAmIn = parts.some((p) => p.phone === user.phone);
      const src = photoSrc(it.photo);
      let actions = "";
      if (!isTaken(it)) {
        actions = `<button type="button" class="btn primary small" data-act="claim">I'll get this</button>
                   <button type="button" class="btn ghost small" data-act="share">Share with…</button>`;
      } else if (iAmIn) {
        actions = `<button type="button" class="btn ghost small" data-act="share">Edit share</button>
                   <button type="button" class="btn ghost small" data-act="leave">Leave / unclaim</button>`;
      } else {
        actions = `<span class="muted">Already taken or shared</span>`;
      }
      return `<article class="item" data-id="${escapeHtml(it.id)}">
        <div class="item-top"><h3>${escapeHtml(it.name)}</h3><span class="badge ${st.cls}">${escapeHtml(st.text)}</span></div>
        ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
        ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
        ${src ? `<img class="thumb" src="${escapeHtml(src)}" alt="" />` : ""}
        <div class="actions">${actions}</div>
      </article>`;
    }).join("");
    if (privateCount) html += `<div class="private-placeholder">${privateCount} private item${privateCount === 1 ? "" : "s"}</div>`;
    html += `</div></article>`;
    body.innerHTML = html;
  }

  function renderFamily() {
    if (selectedPersonKey) {
      $("#person-picker").hidden = true;
      $("#person-list-view").hidden = false;
      renderPersonList(selectedPersonKey);
    } else {
      $("#person-picker").hidden = false;
      $("#person-list-view").hidden = true;
      renderPersonPicker();
    }
  }

  function render() {
    if (!user || !state) return;
    $("#display-name").textContent = user.name;
    $("#display-phone").textContent = user.phone;
    const isAdmin = state.admin && state.admin.phone === user.phone;
    $("#link-admin").hidden = !isAdmin;
    // keep room on admin link
    $("#link-admin").href = `admin.html?room=${encodeURIComponent(ROOM)}`;
    renderMyItems();
    renderFamily();
  }

  function showMain() {
    $("#screen-login").hidden = true;
    $("#screen-main").hidden = false;
    $("#btn-share-link").hidden = false;
    render();
  }
  function showLogin() {
    $("#screen-login").hidden = false;
    $("#screen-main").hidden = true;
    $("#btn-share-link").hidden = true;
    $("#link-admin").hidden = true;
    // Admin link visible on login only as plain URL hint via open note; family uses admin.html directly
    $("#login-open-note").hidden = gateEnabled();
    // Always show a discreet admin entry for first-time setup when no admin yet
    if (!state.admin) {
      $("#link-admin").hidden = false;
      $("#link-admin").href = `admin.html?room=${encodeURIComponent(ROOM)}`;
      $("#link-admin").textContent = "Admin setup";
    }
  }

  async function onLogin() {
    const countryId = $("#login-country").value;
    const phone = toE164(countryId, $("#input-phone").value);
    const code = ($("#input-code").value || "").trim();
    if (phone.replace(/\D/g, "").length < 8) { toast("Enter a full phone number"); return; }

    if (!gateEnabled()) {
      toast("Ask Francky to finish Admin setup first");
      return;
    }
    const m = registeredMembers().find((x) => x.phone === phone);
    if (!m || String(m.code) !== code) {
      toast("Phone or login code not recognised");
      return;
    }
    user = { phone: m.phone, name: m.name, memberId: m.id, countryId };
    localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(user));
    showMain();
    toast("Welcome, " + m.name);
  }

  function validateSession() {
    if (!user) return false;
    if (!gateEnabled()) return false;
    const m = registeredMembers().find((x) => x.phone === user.phone);
    if (!m || (user.memberId && m.id !== user.memberId && m.phone !== user.phone)) {
      // allow match by phone even if id differs
    }
    if (!m) return false;
    user.name = m.name;
    user.memberId = m.id;
    return true;
  }

  async function onAdd(e) {
    e.preventDefault();
    const name = ($("#item-name").value || "").trim();
    if (!name) return;
    const photo = pendingPhoto;
    await mutate((s) => {
      let m = s.members.find((x) => x.phone === user.phone);
      if (!m) {
        m = { id: uid("m"), phone: user.phone, name: user.name, code: null, placeholder: false };
        s.members.push(m);
      }
      user.memberId = m.id;
      s.items.push({
        id: uid("i"), ownerId: m.id, ownerName: user.name, ownerPhone: user.phone,
        name, notes: ($("#item-notes").value || "").trim(), link: ($("#item-link").value || "").trim(),
        photo, private: $("#item-private").checked,
        claimedBy: null, claimedByPhone: null, claimedAt: null, sharers: [],
        createdAt: Date.now(), updatedAt: Date.now()
      });
      return s;
    });
    $("#form-add").reset();
    pendingPhoto = null;
    $("#photo-preview-wrap").hidden = true;
    toast("Wish added");
  }

  async function claimItem(id) {
    const ok = await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (isOwner(it)) { toast("You can’t claim your own item"); return false; }
      if (it.private) { toast("That item is private"); return false; }
      if (isTaken(it)) { toast("Already taken or shared"); return false; }
      it.claimedBy = user.name;
      it.claimedByPhone = user.phone;
      it.claimedAt = Date.now();
      it.sharers = [];
      it.updatedAt = Date.now();
      return s;
    });
    const it = state.items.find((x) => x.id === id);
    if (it && it.claimedByPhone && it.claimedByPhone !== user.phone) toast("Someone else got there first");
    else if (ok) toast("Claimed");
  }

  function openShareDialog(id) {
    const it = state.items.find((x) => x.id === id);
    if (!it || isOwner(it) || it.private) return;
    if (isTaken(it) && !participants(it).some((p) => p.phone === user.phone)) {
      toast("Already taken or shared");
      return;
    }
    $("#share-item-id").value = id;
    const candidates = registeredMembers().filter((m) => m.phone !== it.ownerPhone && m.phone !== user.phone);
    const current = new Set((it.sharers || []).map((s) => s.phone));
    // also include placeholder-named people from lists? only registered
    $("#share-member-list").innerHTML = candidates.length
      ? candidates.map((m) => `<label class="check"><input type="checkbox" value="${escapeHtml(m.phone)}" data-name="${escapeHtml(m.name)}" ${current.has(m.phone) ? "checked" : ""}/><span>${escapeHtml(m.name)} · ${escapeHtml(m.phone)}</span></label>`).join("")
      : `<div class="empty">No other registered family members yet. Add them in Admin, or claim alone.</div>`;
    $("#share-dialog").showModal();
  }

  async function saveShare(e) {
    e.preventDefault();
    const id = $("#share-item-id").value;
    const picks = $$("#share-member-list input[type=checkbox]:checked").map((el) => ({
      phone: el.value, name: el.dataset.name
    }));
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (isOwner(it) || it.private) return false;
      const parts = participants(it);
      const iAmIn = parts.some((p) => p.phone === user.phone);
      if (isTaken(it) && !iAmIn) { toast("Already taken or shared"); return false; }
      it.claimedBy = user.name;
      it.claimedByPhone = user.phone;
      it.claimedAt = it.claimedAt || Date.now();
      it.sharers = picks;
      it.updatedAt = Date.now();
      return s;
    });
    $("#share-dialog").close();
    toast(picks.length ? "Shared gift saved" : "Saved as your claim");
  }

  async function leaveItem(id) {
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      const parts = participants(it);
      if (!parts.some((p) => p.phone === user.phone)) return false;
      // remove self
      it.sharers = (it.sharers || []).filter((p) => p.phone !== user.phone);
      if (it.claimedByPhone === user.phone) {
        if (it.sharers.length) {
          const next = it.sharers.shift();
          it.claimedBy = next.name;
          it.claimedByPhone = next.phone;
        } else {
          it.claimedBy = null;
          it.claimedByPhone = null;
          it.claimedAt = null;
        }
      }
      it.updatedAt = Date.now();
      return s;
    });
    toast("You left this gift");
  }

  async function deleteItem(id) {
    if (!confirm("Remove this wish?")) return;
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !isOwner(it)) return false;
      s.items = s.items.filter((x) => x.id !== id);
      return s;
    });
  }

  async function togglePrivate(id) {
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !isOwner(it)) return false;
      it.private = !it.private;
      it.updatedAt = Date.now();
      return s;
    });
  }

  function openEdit(id) {
    const it = state.items.find((x) => x.id === id);
    if (!it || !isOwner(it)) return;
    $("#edit-id").value = it.id;
    $("#edit-name").value = it.name;
    $("#edit-notes").value = it.notes || "";
    $("#edit-link").value = it.link || "";
    $("#edit-private").checked = !!it.private;
    $("#edit-clear-photo").checked = false;
    $("#edit-photo").value = "";
    $("#edit-dialog").showModal();
  }

  async function saveEdit(e) {
    e.preventDefault();
    const id = $("#edit-id").value;
    const name = ($("#edit-name").value || "").trim();
    if (!name) return;
    let newPhoto;
    const file = $("#edit-photo").files && $("#edit-photo").files[0];
    if (file) {
      try { newPhoto = await compressImage(file); }
      catch (err) { toast(err.message || "Photo failed"); return; }
    }
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !isOwner(it)) return false;
      it.name = name;
      it.notes = ($("#edit-notes").value || "").trim();
      it.link = ($("#edit-link").value || "").trim();
      it.private = $("#edit-private").checked;
      if ($("#edit-clear-photo").checked) it.photo = null;
      if (newPhoto) it.photo = newPhoto;
      it.updatedAt = Date.now();
      return s;
    });
    $("#edit-dialog").close();
    toast("Saved");
  }

  async function poll() {
    if (writing || !user) return;
    try {
      const remote = migrateState(await fetchRemote());
      if (remote.updatedAt && state && remote.updatedAt !== state.updatedAt) {
        state = remote; saveLocal();
        if (!validateSession()) {
          localStorage.removeItem(LS_USER + ":" + ROOM);
          user = null; showLogin(); toast("Please sign in again");
          return;
        }
        render(); setSync("Updated just now");
      } else setSync("Up to date");
    } catch (_) { setSync("Offline · showing this phone’s copy"); }
  }

  async function boot() {
    // preserve room on admin link from login
    const adminHref = `admin.html?room=${encodeURIComponent(ROOM)}`;
    $("#link-admin").href = adminHref;

    fillCountrySelect($("#login-country"));
    bindCountry($("#login-country"), $("#login-dial"));

    $$(".tab").forEach((btn) => btn.addEventListener("click", () => {
      $$(".tab").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", b === btn ? "true" : "false");
      });
      const tab = btn.dataset.tab;
      $("#panel-mine").hidden = tab !== "mine";
      $("#panel-family").hidden = tab !== "family";
      if (tab === "family") { selectedPersonKey = null; renderFamily(); }
    }));

    $("#item-photo").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        pendingPhoto = await compressImage(file);
        $("#photo-preview").src = pendingPhoto;
        $("#photo-preview-wrap").hidden = false;
      } catch (err) { toast(err.message || "Photo failed"); pendingPhoto = null; }
    });
    $("#btn-clear-photo").addEventListener("click", () => {
      pendingPhoto = null; $("#item-photo").value = ""; $("#photo-preview-wrap").hidden = true;
    });

    $("#btn-login").addEventListener("click", onLogin);
    $("#form-add").addEventListener("submit", onAdd);
    $("#form-edit").addEventListener("submit", saveEdit);
    $("#btn-edit-cancel").addEventListener("click", () => $("#edit-dialog").close());
    $("#form-share").addEventListener("submit", saveShare);
    $("#btn-share-cancel").addEventListener("click", () => $("#share-dialog").close());
    $("#btn-logout").addEventListener("click", () => {
      localStorage.removeItem(LS_USER + ":" + ROOM);
      user = null; selectedPersonKey = null; showLogin();
    });
    $("#btn-share-link").addEventListener("click", async () => {
      const url = shareUrl();
      try { await navigator.clipboard.writeText(url); toast("Share link copied"); }
      catch (_) { prompt("Copy this link:", url); }
    });
    $("#btn-back-people").addEventListener("click", () => { selectedPersonKey = null; renderFamily(); });

    $("#person-picker").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-person]");
      if (!btn) return;
      selectedPersonKey = btn.dataset.person;
      renderFamily();
    });

    $("#my-items").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const id = btn.closest("[data-id]")?.dataset.id;
      if (!id) return;
      if (btn.dataset.act === "edit") openEdit(id);
      if (btn.dataset.act === "delete") deleteItem(id);
      if (btn.dataset.act === "toggle-private") togglePrivate(id);
    });

    $("#person-list-body").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const id = btn.closest("[data-id]")?.dataset.id;
      if (!id) return;
      if (btn.dataset.act === "claim") claimItem(id);
      if (btn.dataset.act === "share") openShareDialog(id);
      if (btn.dataset.act === "leave") leaveItem(id);
    });

    setSync("Loading…");
    await initState();

    // Fix admin link with room
    $("#back-app") && ($("#back-app").href = shareUrl());

    try {
      const saved = JSON.parse(localStorage.getItem(LS_USER + ":" + ROOM) || "null");
      if (saved && saved.phone) {
        user = saved;
        if (validateSession()) showMain();
        else {
          localStorage.removeItem(LS_USER + ":" + ROOM);
          user = null;
          showLogin();
          if (gateEnabled()) toast("Please sign in with your phone and code");
        }
      } else showLogin();
    } catch (_) { showLogin(); }

    clearInterval(pollTimer);
    pollTimer = setInterval(poll, POLL_MS);
  }

  boot();
})();
