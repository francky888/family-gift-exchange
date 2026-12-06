(function () {
  "use strict";

  const DEFAULT_ROOM = "0413c5fa843b26816ceb6276";
  const LS_ADMIN = "giftx-admin-v3";
  const LS_USER = "giftx-user-v3";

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
  const AVATAR_API = `https://mantledb.sh/v2/xmas-fc-${ROOM}/avatars`;

  let state = null;
  let adminSession = null;
  let avatars = { byId: {}, updatedAt: 0 };
  let avatarTargetId = null;
  let avatarBusy = false;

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

  function makeToken() {
    const a = new Uint8Array(18);
    crypto.getRandomValues(a);
    return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function firstName(name) {
    return String(name || "").trim().replace(/\s+Cheung\s*$/i, "").trim();
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function personalUrl(token) {
    const u = new URL(location.href);
    u.pathname = u.pathname.replace(/admin\.html$/, "index.html");
    u.search = "";
    u.hash = "";
    u.searchParams.set("room", ROOM);
    u.searchParams.set("login", token);
    return u.toString();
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

  function avatarUrl(id) {
    return `https://mantledb.sh/v2/xmas-fc-${ROOM}/ava/${encodeURIComponent(id)}`;
  }

  function readAvatarPayload(data) {
    if (!data) return null;
    if (typeof data === "string" && data.indexOf("data:image") === 0) return data;
    if (typeof data === "object" && typeof data.data === "string" && data.data.indexOf("data:image") === 0) return data.data;
    return null;
  }

  async function fetchAvatars() {
    const byId = {};
    try {
      const res = await fetch(AVATAR_API, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (data && data.byId && typeof data.byId === "object") {
          for (const [id, src] of Object.entries(data.byId)) {
            const v = readAvatarPayload(src);
            if (v) byId[id] = v;
          }
        }
      }
    } catch (_) {}
    const ids = new Set(Object.keys(byId));
    if (state && Array.isArray(state.members)) state.members.forEach((m) => ids.add(m.id));
    await Promise.all([...ids].map(async (id) => {
      try {
        const res = await fetch(avatarUrl(id), { cache: "no-store" });
        if (!res.ok) return;
        const v = readAvatarPayload(await res.json());
        if (v) byId[id] = v;
      } catch (_) {}
    }));
    avatars = { byId, updatedAt: Date.now() };
  }

  async function putAvatars(next) {
    const byId = (next && next.byId) || {};
    const prev = (avatars && avatars.byId) || {};
    const changed = Object.keys(byId).filter((id) => byId[id] && byId[id] !== prev[id]);
    const ids = changed.length ? changed : Object.keys(byId);
    for (const id of ids) {
      const data = byId[id];
      if (!data) continue;
      const res = await fetch(avatarUrl(id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data, updatedAt: Date.now() })
      });
      if (!res.ok) {
        throw new Error(res.status === 413
          ? "Photo is too large to save — try a smaller photo"
          : "Could not save photo (" + res.status + ")");
      }
    }
    avatars = { byId: { ...prev, ...byId }, updatedAt: Date.now() };
  }


  function setUploadStatus(el, busy, text) {
    if (!el) return;
    el.hidden = !busy;
    el.innerHTML = busy
      ? `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(text || "Uploading photo…")}</span>`
      : "";
  }

  function compressAvatar(file) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve(null);
      if (file.size > 8 * 1024 * 1024) return reject(new Error("Photo too large (max 8MB)"));
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const side = 200;
        const scale = Math.min(1, side / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        let q = 0.55, data = canvas.toDataURL("image/jpeg", q);
        while (data.length > 12000 && q > 0.3) { q -= 0.08; data = canvas.toDataURL("image/jpeg", q); }
        resolve(data);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read photo")); };
      img.src = url;
    });
  }

  function initials(name) {
    if (/^parents$/i.test(name || "")) return "P";
    const parts = String(name || "").split(/[\s-]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || "?").slice(0, 2).toUpperCase();
  }

  function ensureShape(raw) {
    const seed = window.GIFT_SEED;
    const s = raw && typeof raw === "object" ? structuredClone(raw) : {};
    if (!Array.isArray(s.members)) s.members = [];
    if (!Array.isArray(s.items)) s.items = [];
    s.version = 4;
    s.seeded = true;

    for (const m of s.members) {
      m.name = firstName(m.name);
      delete m.phone;
      delete m.countryId;
      delete m.placeholder;
      if (!m.loginToken) m.loginToken = makeToken();
      if (!("code" in m) || m.code === "") m.code = m.code || null;
      if (firstName(m.name) === "Francky" && !m.code) m.code = "8197";
      if (!("isJoint" in m)) m.isJoint = !!m.isJoint;
      if (!("jointOwnerIds" in m)) m.jointOwnerIds = m.jointOwnerIds || null;
    }

    for (const sm of seed.members) {
      let m = s.members.find((x) => firstName(x.name).toLowerCase() === sm.name.toLowerCase());
      if (!m && (sm.id === "m-jeanluc" || sm.id === "m-william")) m = s.members.find((x) => x.id === sm.id);
      if (!m) s.members.push({ ...sm });
      else {
        m.name = sm.name;
        if (["m-jeanluc", "m-william", "m-parents", "m-francky"].includes(sm.id) &&
            (!m.id || String(m.id).startsWith("m-lr") || m.id === sm.id || sm.id !== "m-francky")) {
          // Keep existing Francky id if already set from live data; otherwise adopt seed ids for known people
          if (sm.id !== "m-francky") m.id = sm.id;
        }
        if (!m.loginToken) m.loginToken = sm.loginToken;
        if (!m.code && sm.code) m.code = sm.code;
        if (sm.isJoint) { m.isJoint = true; m.jointOwnerIds = [...sm.jointOwnerIds]; }
        if (sm.isAdmin) m.isAdmin = true;
      }
    }

    // Prefer stable seed tokens for known people ONLY when missing
    for (const sm of seed.members) {
      const m = s.members.find((x) => firstName(x.name).toLowerCase() === sm.name.toLowerCase());
      if (m && !m.loginToken) m.loginToken = sm.loginToken;
    }

    // Admin
    let adm = null;
    if (s.admin && s.admin.memberId) adm = s.members.find((m) => m.id === s.admin.memberId);
    if (!adm && s.admin && s.admin.name) adm = s.members.find((m) => firstName(m.name) === firstName(s.admin.name));
    if (!adm) adm = s.members.find((m) => m.isAdmin) || s.members.find((m) => m.name === "Francky");
    if (adm) {
      adm.isAdmin = true;
      s.admin = { memberId: adm.id, name: adm.name, setupAt: (s.admin && s.admin.setupAt) || Date.now() };
      // Keep Francky's existing code if present
    } else {
      s.admin = null;
    }

    // Items cleanup
    const byId = new Map(s.items.map((i) => [i.id, i]));
    for (const it of s.items) {
      delete it.ownerPhone;
      delete it.claimedByPhone;
      it.ownerName = firstName(it.ownerName);
      if (/jean-?luc/i.test(it.ownerName) || it.ownerId === "m-jeanluc") {
        it.ownerId = "m-jeanluc";
        it.ownerName = "Jean-Luc";
      }
      if (!Array.isArray(it.sharers)) it.sharers = [];
      it.sharers = it.sharers.map((sh) => ({ name: firstName(sh.name), memberId: sh.memberId || null }));
      if (it.claimedBy) it.claimedBy = firstName(it.claimedBy);
      if (!("claimedById" in it)) it.claimedById = null;
      if (it.claimedBy && !it.claimedById) {
        const cm = s.members.find((m) => m.name.toLowerCase() === it.claimedBy.toLowerCase());
        if (cm) it.claimedById = cm.id;
      }
    }
    for (const it of seed.items) {
      if (!byId.has(it.id)) {
        s.items.push({
          ...it, claimedBy: null, claimedById: null, claimedAt: null, sharers: [],
          createdAt: Date.now(), updatedAt: Date.now()
        });
      } else {
        const cur = byId.get(it.id);
        if (!cur.photo && it.photo) cur.photo = it.photo;
        if (!cur.link && it.link) cur.link = it.link;
        cur.ownerId = it.ownerId;
        cur.ownerName = it.ownerName;
      }
    }

    // Jean-Luc gift photos and the broken Lululemon pants URL were removed on purpose.
    // Always strip them after seed merge so a stale client cannot write them back.
    for (const id of ["jl-1", "jl-2", "jl-3"]) {
      const cur = byId.get(id);
      if (!cur) continue;
      cur.photo = null;
      if (id === "jl-2") cur.link = "";
    }

    return s;
  }

  function needsSetup() {
    return !state.admin || !state.admin.memberId;
  }

  function showGate() {
    $("#admin-gate").hidden = false;
    $("#admin-main").hidden = true;
    $("#btn-admin-logout").hidden = true;
    const setup = needsSetup();
    $("#setup-block").hidden = !setup;
    $("#gate-title").textContent = setup ? "First-time admin setup" : "Admin login";
    $("#gate-hint").textContent = setup
      ? "Set admin name (Francky) and a login code."
      : "Enter Francky’s name and login code, or open Francky’s personal login link then visit Admin.";
    $("#btn-admin-enter").textContent = setup ? "Create admin access" : "Enter admin";
  }

  function showMain() {
    $("#admin-gate").hidden = true;
    $("#admin-main").hidden = false;
    $("#btn-admin-logout").hidden = false;
    $("#back-app").href = `index.html?room=${encodeURIComponent(ROOM)}`;
    renderMembers();
  }

  function renderMembers() {
    const box = $("#member-table");
    const list = [...state.members].sort((a, b) => a.name.localeCompare(b.name));
    box.innerHTML = list.map((m) => {
      const isAdm = state.admin && state.admin.memberId === m.id;
      const url = personalUrl(m.loginToken);
      const note = m.isJoint ? "Joint list for Angeline & Vincent" : (m.code ? `Backup code: ${m.code}` : "Personal link sign-in");
      const src = avatars.byId && avatars.byId[m.id];
      const face = src
        ? `<img src="${escapeHtml(src)}" alt="" />`
        : `<span class="ini">${escapeHtml(initials(m.name))}</span>`;
      const faceClass = m.isJoint || /^parents$/i.test(m.name) ? "avatar-face group" : "avatar-face";
      return `<article class="item" data-id="${escapeHtml(m.id)}">
        <div class="item-top">
          <h3>${escapeHtml(m.name)}${isAdm ? " · admin" : ""}</h3>
        </div>
        <div class="admin-avatar-row">
          <span class="${faceClass}">${face}</span>
          <button type="button" class="btn ghost small" data-act="avatar">${src ? "Change photo" : "Upload photo"}</button>
        </div>
        <p class="notes">${escapeHtml(note)}</p>
        <div class="link-box">${escapeHtml(url)}</div>
        <div class="actions">
          <button type="button" class="btn primary small" data-act="copy" data-url="${escapeHtml(url)}" data-name="${escapeHtml(m.name)}">Copy WhatsApp link</button>
          <button type="button" class="btn ghost small" data-act="edit">Edit</button>
          ${isAdm || m.isJoint || m.id === "m-jeanluc" || m.id === "m-william" ? "" : `<button type="button" class="btn danger small" data-act="remove">Remove</button>`}
        </div>
      </article>`;
    }).join("");
  }

  async function onEnter() {
    const name = firstName($("#admin-name").value) || "Francky";
    const code = ($("#admin-code").value || "").trim();
    if (!code) { toast("Enter a login code"); return; }

    if (needsSetup()) {
      let m = state.members.find((x) => firstName(x.name).toLowerCase() === name.toLowerCase());
      if (!m) {
        m = { id: uid("m"), name, loginToken: makeToken(), code, isAdmin: true };
        state.members.push(m);
      } else {
        m.name = name; m.code = code; m.isAdmin = true;
        if (!m.loginToken) m.loginToken = makeToken();
      }
      state.admin = { memberId: m.id, name: m.name, setupAt: Date.now() };
      await putState(state);
      adminSession = { memberId: m.id, name: m.name, loginToken: m.loginToken };
      localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
      // also sync main app session
      localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(adminSession));
      toast("Admin ready");
      showMain();
      return;
    }

    const adm = state.members.find((m) => m.id === state.admin.memberId);
    if (!adm || firstName(adm.name).toLowerCase() !== name.toLowerCase()) {
      toast("Not the admin name for this room");
      return;
    }
    if (!adm.code) {
      toast("No admin login code is set — use Francky’s personal link, then open Admin");
      return;
    }
    if (String(adm.code).trim() !== code) {
      toast("Wrong login code");
      return;
    }
    adminSession = { memberId: adm.id, name: adm.name, loginToken: adm.loginToken };
    localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
    localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(adminSession));
    showMain();
  }

  async function saveMember() {
    const name = firstName($("#mem-name").value);
    const code = ($("#mem-code").value || "").trim() || null;
    const editId = $("#edit-member-id").value;
    if (!name) { toast("Enter a first name"); return; }

    state = ensureShape(await getState());
    if (!state.admin || state.admin.memberId !== adminSession.memberId) {
      toast("Admin session expired"); showGate(); return;
    }

    let m = editId ? state.members.find((x) => x.id === editId) : null;
    if (!m) m = state.members.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!m) {
      m = { id: uid("m"), name, loginToken: makeToken(), code, isAdmin: false, isJoint: false, jointOwnerIds: null };
      state.members.push(m);
    } else {
      m.name = name;
      if (code) m.code = code; // keep an existing code if the box is left blank
      if (!m.loginToken) m.loginToken = makeToken();
    }
    if (state.admin.memberId === m.id) state.admin.name = m.name;
    await putState(state);
    resetForm();
    renderMembers();
    toast("Member saved");
  }

  function resetForm() {
    $("#edit-member-id").value = "";
    $("#mem-name").value = "";
    $("#mem-code").value = "";
  }

  async function removeMember(id) {
    state = ensureShape(await getState());
    const m = state.members.find((x) => x.id === id);
    if (!m) return;
    if (state.admin && state.admin.memberId === m.id) { toast("Can’t remove the admin"); return; }
    if (m.isJoint || m.id === "m-jeanluc" || m.id === "m-william") { toast("Keep this family list person"); return; }
    if (!confirm(`Remove ${m.name}?`)) return;
    state.members = state.members.filter((x) => x.id !== id);
    await putState(state);
    renderMembers();
    toast("Removed");
  }

  async function boot() {
    $("#back-app").href = `index.html?room=${encodeURIComponent(ROOM)}`;
    $("#btn-admin-enter").addEventListener("click", onEnter);
    ["admin-name", "admin-code"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("keydown", (e) => { if (e.key === "Enter") onEnter(); });
    });
    $("#avatar-file") && $("#avatar-file").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      const id = avatarTargetId;
      avatarTargetId = null;
      if (!file || !id || avatarBusy) return;
      const card = document.querySelector(`#member-table [data-id="${CSS.escape(id)}"]`);
      const face = card && card.querySelector(".avatar-face");
      const prevHtml = face ? face.innerHTML : "";
      const prevClass = face ? face.className : "";
      const preview = URL.createObjectURL(file);
      avatarBusy = true;
      if (face) {
        face.classList.add("uploading");
        face.innerHTML = `<img src="${preview}" alt="" />`;
      }
      Array.from(document.querySelectorAll("#member-table [data-act=avatar]")).forEach((b) => { b.disabled = true; });
      const actBtn = card && card.querySelector("[data-act=avatar]");
      if (actBtn) actBtn.textContent = "Uploading…";
      setUploadStatus($("#admin-upload-status"), true, "Uploading photo…");
      try {
        const data = await compressAvatar(file);
        await fetchAvatars();
        const next = { byId: { ...(avatars.byId || {}), [id]: data }, updatedAt: Date.now() };
        await putAvatars(next);
        avatarBusy = false;
        setUploadStatus($("#admin-upload-status"), false);
        try { URL.revokeObjectURL(preview); } catch (_) {}
        renderMembers();
        toast("Photo uploaded");
      } catch (err) {
        avatarBusy = false;
        if (face) {
          face.className = prevClass;
          face.innerHTML = prevHtml;
        }
        Array.from(document.querySelectorAll("#member-table [data-act=avatar]")).forEach((b) => { b.disabled = false; });
        if (actBtn) actBtn.textContent = prevHtml && prevHtml.indexOf("<img") >= 0 ? "Change photo" : "Upload photo";
        setUploadStatus($("#admin-upload-status"), false);
        try { URL.revokeObjectURL(preview); } catch (_) {}
        toast(err.message || "Could not upload photo. Try again.");
      }
    });
    $("#btn-save-member").addEventListener("click", saveMember);
    $("#btn-reset-member").addEventListener("click", resetForm);
    $("#btn-admin-logout").addEventListener("click", () => {
      localStorage.removeItem(LS_ADMIN + ":" + ROOM);
      adminSession = null;
      showGate();
    });
    $("#member-table").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const card = btn.closest("[data-id]");
      const id = card && card.dataset.id;
      if (btn.dataset.act === "copy") {
        const url = btn.dataset.url;
        const name = btn.dataset.name;
        const text = `${name}'s gift list login:\n${url}`;
        try { await navigator.clipboard.writeText(text); toast("Copied for WhatsApp"); }
        catch (_) { prompt("Copy this:", text); }
        return;
      }
      if (btn.dataset.act === "avatar") {
        if (!id || avatarBusy) return;
        avatarTargetId = id;
        $("#avatar-file").click();
        return;
      }
      if (!id) return;
      if (btn.dataset.act === "remove") removeMember(id);
      if (btn.dataset.act === "edit") {
        const m = state.members.find((x) => x.id === id);
        if (!m) return;
        $("#edit-member-id").value = m.id;
        $("#mem-name").value = m.name;
        $("#mem-code").value = m.code || "";
      }
    });

    try {
      const remote = await getState();
      state = ensureShape(remote);
      const fingerprint = (s) => {
        if (!s) return "";
        const copy = structuredClone(s);
        delete copy.updatedAt;
        return JSON.stringify(copy);
      };
      if (fingerprint(state) !== fingerprint(remote)) await putState(state);
      await fetchAvatars();
    } catch (_) {
      toast("Could not load room data");
      state = ensureShape({});
    }

    // If main-app session is admin, allow admin page
    try {
      const mainUser = JSON.parse(localStorage.getItem(LS_USER + ":" + ROOM) || "null");
      if (mainUser && state.admin && mainUser.memberId === state.admin.memberId &&
          mainUser.loginToken && state.members.find((m) => m.id === mainUser.memberId)?.loginToken === mainUser.loginToken) {
        adminSession = mainUser;
        localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
        showMain();
        return;
      }
    } catch (_) {}

    try {
      const saved = JSON.parse(localStorage.getItem(LS_ADMIN + ":" + ROOM) || "null");
      if (saved && state.admin && saved.memberId === state.admin.memberId) {
        const m = state.members.find((x) => x.id === saved.memberId);
        if (m && m.loginToken === saved.loginToken) {
          adminSession = { memberId: m.id, name: m.name, loginToken: m.loginToken };
          showMain();
          return;
        }
      }
    } catch (_) {}

    // Magic link on admin page? redirect pattern via index login then admin — also accept ?login=
    const loginTok = new URLSearchParams(location.search).get("login");
    if (loginTok) {
      const m = state.members.find((x) => x.loginToken === loginTok);
      if (m && state.admin && m.id === state.admin.memberId) {
        adminSession = { memberId: m.id, name: m.name, loginToken: m.loginToken };
        localStorage.setItem(LS_ADMIN + ":" + ROOM, JSON.stringify(adminSession));
        localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(adminSession));
        const u = new URL(location.href);
        u.searchParams.delete("login");
        u.searchParams.set("room", ROOM);
        history.replaceState(null, "", u.pathname + "?" + u.searchParams.toString());
        showMain();
        return;
      }
    }

    showGate();
  }

  boot();
})();
