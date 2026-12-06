(function () {
  "use strict";

  const DEFAULT_ROOM = "0413c5fa843b26816ceb6276";
  const POLL_MS = 2000;
  const LS_USER = "giftx-user-v1";
  const LS_STATE = "giftx-state-v1";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function roomFromUrl() {
    const u = new URL(location.href);
    const q = u.searchParams.get("room");
    if (q && /^[a-zA-Z0-9_-]{8,64}$/.test(q)) return q;
    const hash = (u.hash || "").replace(/^#/, "");
    const m = hash.match(/(?:^|[?&])room=([a-zA-Z0-9_-]{8,64})/);
    if (m) return m[1];
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(hash)) return hash;
    // ensure shareable URL has room token
    u.searchParams.set("room", DEFAULT_ROOM);
    history.replaceState(null, "", u.toString());
    return DEFAULT_ROOM;
  }

  const ROOM = roomFromUrl();
  const API = `https://mantledb.sh/v2/xmas-fc-${ROOM}/state`;

  let user = null;
  let state = null;
  let pendingPhoto = null;
  let pollTimer = null;
  let writing = false;

  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function uid(prefix) {
    return prefix + "-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function normalizePhone(raw) {
    return String(raw || "").replace(/[^\d+]/g, "").slice(0, 24);
  }

  function shareUrl() {
    const u = new URL(location.href);
    u.search = "";
    u.hash = "";
    u.searchParams.set("room", ROOM);
    return u.toString();
  }

  function buildSeedState() {
    const seed = window.GIFT_SEED || { members: [], items: [] };
    const now = Date.now();
    return {
      version: 2,
      seeded: true,
      members: seed.members.map((m) => ({ ...m })),
      items: seed.items.map((it) => ({
        id: it.id,
        ownerId: it.ownerId,
        ownerName: it.ownerName,
        ownerPhone: (seed.members.find((m) => m.id === it.ownerId) || {}).phone || "",
        name: it.name,
        notes: it.notes || "",
        link: it.link || "",
        photo: null,
        private: !!it.private,
        claimedBy: null,
        claimedByPhone: null,
        claimedAt: null,
        createdAt: now,
        updatedAt: now
      })),
      updatedAt: now
    };
  }

  function saveLocal() {
    try {
      localStorage.setItem(LS_STATE + ":" + ROOM, JSON.stringify(state));
    } catch (_) { /* quota */ }
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(LS_STATE + ":" + ROOM);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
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

  function ensureSeeded(s) {
    if (!s || !Array.isArray(s.items) || !Array.isArray(s.members)) return buildSeedState();
    const seed = buildSeedState();
    const ids = new Set(s.items.map((i) => i.id));
    let changed = false;
    for (const m of seed.members) {
      if (!s.members.some((x) => x.id === m.id)) {
        s.members.push(m);
        changed = true;
      }
    }
    for (const it of seed.items) {
      if (!ids.has(it.id)) {
        s.items.push(it);
        changed = true;
      }
    }
    // normalize claim/private fields
    for (const it of s.items) {
      if (typeof it.private !== "boolean") it.private = false;
      if (!("claimedBy" in it)) it.claimedBy = null;
      if (!("claimedByPhone" in it)) it.claimedByPhone = null;
      if (!("claimedAt" in it)) it.claimedAt = null;
      if (!("photo" in it)) it.photo = null;
    }
    if (changed) s.updatedAt = Date.now();
    return s;
  }

  async function initState() {
    let remote = null;
    try {
      remote = await fetchRemote();
      if (!remote || typeof remote !== "object" || !remote.version) remote = null;
    } catch (_) {
      remote = null;
    }
    const local = loadLocal();
    if (remote && remote.seeded) {
      state = ensureSeeded(remote);
    } else if (local && local.seeded) {
      state = ensureSeeded(local);
    } else {
      state = buildSeedState();
    }
    // Prefer newer updatedAt when both exist
    if (remote && local && remote.updatedAt && local.updatedAt) {
      state = ensureSeeded(remote.updatedAt >= local.updatedAt ? remote : local);
    }
    saveLocal();
    try {
      await putRemote(state);
    } catch (_) { /* offline ok — UI still works from local */ }
  }

  async function mutate(mutator, { retries = 4 } = {}) {
    writing = true;
    setSync("Saving…");
    let lastErr = null;
    for (let i = 0; i < retries; i++) {
      try {
        let base;
        try {
          base = ensureSeeded(await fetchRemote());
        } catch (_) {
          base = structuredClone(state);
        }
        const next = mutator(structuredClone(base));
        if (next === false) {
          writing = false;
          setSync("Up to date");
          return false;
        }
        next.updatedAt = Date.now();
        await putRemote(next);
        // verify for claim races
        let verified = next;
        try {
          verified = ensureSeeded(await fetchRemote());
        } catch (_) {}
        state = verified;
        saveLocal();
        writing = false;
        setSync("Up to date");
        render();
        return true;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 150 + i * 120));
      }
    }
    // local fallback
    const next = mutator(structuredClone(state));
    if (next !== false) {
      next.updatedAt = Date.now();
      state = next;
      saveLocal();
      render();
    }
    writing = false;
    setSync("Saved on this phone (sync pending)");
    if (lastErr) console.warn(lastErr);
    return true;
  }

  function setSync(text) {
    const el = $("#sync-status");
    if (el) el.textContent = text;
  }

  function compressImage(file, maxSide = 720, quality = 0.55) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve(null);
      if (file.size > 8 * 1024 * 1024) return reject(new Error("Photo too large (max 8MB)"));
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        let data = canvas.toDataURL("image/jpeg", quality);
        // shrink further if still big (~45KB target for MantleDB headroom)
        let q = quality;
        while (data.length > 60000 && q > 0.35) {
          q -= 0.08;
          data = canvas.toDataURL("image/jpeg", q);
        }
        resolve(data);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Could not read photo"));
      };
      img.src = url;
    });
  }

  function isOwner(item) {
    if (!user) return false;
    if (item.ownerPhone && user.phone && item.ownerPhone === user.phone) return true;
    if (item.ownerId && user.memberId && item.ownerId === user.memberId) return true;
    return item.ownerName === user.name && (!item.ownerPhone || item.ownerPhone === user.phone);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderMyItems() {
    const box = $("#my-items");
    const mine = state.items.filter((it) => isOwner(it));
    if (!mine.length) {
      box.innerHTML = `<div class="empty">Add your first wish above — public or private.</div>`;
      return;
    }
    box.innerHTML = mine
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((it) => {
        // Recipient-blind: owner never sees claim status
        return `<article class="item ${it.private ? "private-own" : ""}" data-id="${escapeHtml(it.id)}">
          <div class="item-top">
            <h3>${escapeHtml(it.name)}</h3>
            ${it.private ? `<span class="badge private">Private</span>` : `<span class="badge open">On your list</span>`}
          </div>
          ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
          ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
          ${it.photo ? `<img class="thumb" src="${it.photo}" alt="" />` : ""}
          <div class="actions">
            <button type="button" class="btn ghost small" data-act="edit">Edit</button>
            <button type="button" class="btn ghost small" data-act="toggle-private">${it.private ? "Make public" : "Make private"}</button>
            <button type="button" class="btn danger small" data-act="delete">Remove</button>
          </div>
        </article>`;
      })
      .join("");
  }

  function renderFamily() {
    const box = $("#family-lists");
    const byOwner = new Map();
    for (const it of state.items) {
      const key = it.ownerId || it.ownerPhone || it.ownerName;
      if (!byOwner.has(key)) {
        byOwner.set(key, {
          ownerId: it.ownerId,
          ownerName: it.ownerName,
          ownerPhone: it.ownerPhone,
          items: []
        });
      }
      byOwner.get(key).items.push(it);
    }
    // also show members with empty lists
    for (const m of state.members) {
      if (![...byOwner.values()].some((g) => g.ownerId === m.id || g.ownerPhone === m.phone)) {
        byOwner.set(m.id, { ownerId: m.id, ownerName: m.name, ownerPhone: m.phone, items: [] });
      }
    }

    const groups = [...byOwner.values()].sort((a, b) => a.ownerName.localeCompare(b.ownerName));
    if (!groups.length) {
      box.innerHTML = `<div class="empty">No lists yet — be the first to add a wish.</div>`;
      return;
    }

    box.innerHTML = groups
      .map((g) => {
        const mine = user && (
          (g.ownerPhone && g.ownerPhone === user.phone) ||
          (g.ownerId && g.ownerId === user.memberId) ||
          g.ownerName === user.name
        );
        if (mine) {
          // On family tab, own list is summarized without claim spoilers
          const n = g.items.length;
          const priv = g.items.filter((i) => i.private).length;
          return `<article class="card person-card">
            <h2>${escapeHtml(g.ownerName)} <span class="muted">(you)</span></h2>
            <p class="count">${n} wish${n === 1 ? "" : "es"}${priv ? ` · ${priv} private` : ""} — open <strong>My list</strong> to edit. Claim status is hidden so gifts stay a surprise.</p>
          </article>`;
        }

        const publicItems = g.items.filter((i) => !i.private);
        const privateCount = g.items.filter((i) => i.private).length;
        const open = publicItems.filter((i) => !i.claimedBy).length;
        const taken = publicItems.filter((i) => i.claimedBy).length;

        let body = "";
        if (!publicItems.length && !privateCount) {
          body = `<div class="empty">No wishes yet.</div>`;
        } else {
          body = publicItems
            .slice()
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .map((it) => {
              const claimed = !!it.claimedBy;
              const iClaimed = claimed && it.claimedByPhone === user.phone;
              return `<article class="item" data-id="${escapeHtml(it.id)}">
                <div class="item-top">
                  <h3>${escapeHtml(it.name)}</h3>
                  ${claimed
                    ? `<span class="badge taken">Taken · ${escapeHtml(it.claimedBy)}</span>`
                    : `<span class="badge open">Available</span>`}
                </div>
                ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
                ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
                ${it.photo ? `<img class="thumb" src="${it.photo}" alt="" />` : ""}
                <div class="actions">
                  ${!claimed
                    ? `<button type="button" class="btn primary small" data-act="claim">I'll get this</button>`
                    : iClaimed
                      ? `<button type="button" class="btn ghost small" data-act="unclaim">Unclaim</button>`
                      : `<span class="muted">Already claimed</span>`}
                </div>
              </article>`;
            })
            .join("");
          if (privateCount) {
            body += `<div class="private-placeholder">${privateCount} private item${privateCount === 1 ? "" : "s"}</div>`;
          }
        }

        return `<article class="card person-card">
          <h2>${escapeHtml(g.ownerName)}</h2>
          <p class="count">${open} available · ${taken} claimed${privateCount ? ` · ${privateCount} private` : ""}</p>
          <div class="items">${body}</div>
        </article>`;
      })
      .join("");
  }

  function render() {
    if (!user || !state) return;
    $("#display-name").textContent = user.name;
    $("#display-phone").textContent = user.phone;
    renderMyItems();
    renderFamily();
  }

  function showMain() {
    $("#screen-login").hidden = true;
    $("#screen-main").hidden = false;
    $("#btn-share").hidden = false;
    render();
  }

  function showLogin() {
    $("#screen-login").hidden = false;
    $("#screen-main").hidden = true;
    $("#btn-share").hidden = true;
  }

  function upsertMember(s, phone, name) {
    let m = s.members.find((x) => x.phone === phone);
    if (!m) {
      m = { id: uid("m"), phone, name };
      s.members.push(m);
    } else {
      m.name = name;
    }
    return m;
  }

  async function onLogin() {
    const phone = normalizePhone($("#input-phone").value);
    const name = ($("#input-name").value || "").trim();
    if (phone.length < 6) {
      toast("Enter a phone number (at least 6 digits)");
      return;
    }
    if (name.length < 1) {
      toast("Enter a display name");
      return;
    }
    user = { phone, name, memberId: null };
    await mutate((s) => {
      const m = upsertMember(s, phone, name);
      user.memberId = m.id;
      return s;
    });
    localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(user));
    showMain();
    toast("Welcome, " + name);
  }

  function bindTabs() {
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$(".tab").forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-selected", b === btn ? "true" : "false");
        });
        const tab = btn.dataset.tab;
        $("#panel-mine").hidden = tab !== "mine";
        $("#panel-family").hidden = tab !== "family";
      });
    });
  }

  function bindPhotoInput() {
    $("#item-photo").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        pendingPhoto = await compressImage(file);
        $("#photo-preview").src = pendingPhoto;
        $("#photo-preview-wrap").hidden = false;
      } catch (err) {
        toast(err.message || "Photo failed");
        pendingPhoto = null;
      }
    });
    $("#btn-clear-photo").addEventListener("click", () => {
      pendingPhoto = null;
      $("#item-photo").value = "";
      $("#photo-preview-wrap").hidden = true;
    });
  }

  async function onAdd(e) {
    e.preventDefault();
    const name = ($("#item-name").value || "").trim();
    if (!name) return;
    const notes = ($("#item-notes").value || "").trim();
    const link = ($("#item-link").value || "").trim();
    const isPrivate = $("#item-private").checked;
    const photo = pendingPhoto;
    await mutate((s) => {
      const m = upsertMember(s, user.phone, user.name);
      user.memberId = m.id;
      s.items.push({
        id: uid("i"),
        ownerId: m.id,
        ownerName: user.name,
        ownerPhone: user.phone,
        name,
        notes,
        link,
        photo,
        private: isPrivate,
        claimedBy: null,
        claimedByPhone: null,
        claimedAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
      return s;
    });
    $("#form-add").reset();
    pendingPhoto = null;
    $("#photo-preview-wrap").hidden = true;
    $("#item-private").checked = false;
    toast("Wish added");
  }

  async function claimItem(id) {
    const ok = await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (isOwner(it)) {
        toast("You can’t claim your own item");
        return false;
      }
      if (it.private) {
        toast("That item is private");
        return false;
      }
      if (it.claimedBy) {
        toast("Already taken by " + it.claimedBy);
        return false;
      }
      it.claimedBy = user.name;
      it.claimedByPhone = user.phone;
      it.claimedAt = Date.now();
      it.updatedAt = Date.now();
      return s;
    });
    // post-verify race
    const it = state.items.find((x) => x.id === id);
    if (it && it.claimedByPhone && it.claimedByPhone !== user.phone) {
      toast("Someone else claimed it first");
    } else if (ok) {
      toast("Claimed — nice!");
    }
  }

  async function unclaimItem(id) {
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (it.claimedByPhone !== user.phone) {
        toast("Only the claimer can unclaim");
        return false;
      }
      it.claimedBy = null;
      it.claimedByPhone = null;
      it.claimedAt = null;
      it.updatedAt = Date.now();
      return s;
    });
    toast("Unclaimed");
  }

  async function deleteItem(id) {
    if (!confirm("Remove this wish?")) return;
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !isOwner(it)) return false;
      s.items = s.items.filter((x) => x.id !== id);
      return s;
    });
    toast("Removed");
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
    let newPhoto = undefined;
    const file = $("#edit-photo").files && $("#edit-photo").files[0];
    if (file) {
      try {
        newPhoto = await compressImage(file);
      } catch (err) {
        toast(err.message || "Photo failed");
        return;
      }
    }
    const clearPhoto = $("#edit-clear-photo").checked;
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !isOwner(it)) return false;
      it.name = name;
      it.notes = ($("#edit-notes").value || "").trim();
      it.link = ($("#edit-link").value || "").trim();
      it.private = $("#edit-private").checked;
      if (clearPhoto) it.photo = null;
      if (newPhoto) it.photo = newPhoto;
      it.updatedAt = Date.now();
      return s;
    });
    $("#edit-dialog").close();
    toast("Saved");
  }

  function bindListActions() {
    $("#my-items").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const card = btn.closest("[data-id]");
      const id = card && card.dataset.id;
      if (!id) return;
      const act = btn.dataset.act;
      if (act === "edit") openEdit(id);
      if (act === "delete") deleteItem(id);
      if (act === "toggle-private") togglePrivate(id);
    });
    $("#family-lists").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const card = btn.closest("[data-id]");
      const id = card && card.dataset.id;
      if (!id) return;
      if (btn.dataset.act === "claim") claimItem(id);
      if (btn.dataset.act === "unclaim") unclaimItem(id);
    });
  }

  async function poll() {
    if (writing || !user) return;
    try {
      const remote = ensureSeeded(await fetchRemote());
      if (remote.updatedAt && state && remote.updatedAt !== state.updatedAt) {
        state = remote;
        saveLocal();
        render();
        setSync("Updated just now");
      } else {
        setSync("Up to date");
      }
    } catch (_) {
      setSync("Offline · showing this phone’s copy");
    }
  }

  function startPoll() {
    clearInterval(pollTimer);
    pollTimer = setInterval(poll, POLL_MS);
  }

  async function boot() {
    bindTabs();
    bindPhotoInput();
    bindListActions();
    $("#btn-login").addEventListener("click", onLogin);
    $("#input-phone").addEventListener("keydown", (e) => { if (e.key === "Enter") onLogin(); });
    $("#input-name").addEventListener("keydown", (e) => { if (e.key === "Enter") onLogin(); });
    $("#form-add").addEventListener("submit", onAdd);
    $("#form-edit").addEventListener("submit", saveEdit);
    $("#btn-edit-cancel").addEventListener("click", () => $("#edit-dialog").close());
    $("#btn-logout").addEventListener("click", () => {
      localStorage.removeItem(LS_USER + ":" + ROOM);
      user = null;
      showLogin();
    });
    $("#btn-share").addEventListener("click", async () => {
      const url = shareUrl();
      try {
        await navigator.clipboard.writeText(url);
        toast("Share link copied");
      } catch (_) {
        prompt("Copy this link for the family:", url);
      }
    });

    setSync("Loading…");
    await initState();

    try {
      const saved = JSON.parse(localStorage.getItem(LS_USER + ":" + ROOM) || "null");
      if (saved && saved.phone && saved.name) {
        user = saved;
        await mutate((s) => {
          const m = upsertMember(s, user.phone, user.name);
          user.memberId = m.id;
          return s;
        });
        showMain();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
    startPoll();
  }

  boot();
})();
