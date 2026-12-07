(function () {
  "use strict";

  const DEFAULT_ROOM = "0413c5fa843b26816ceb6276";
  // Near-real-time without MantleDB's 10k/day cap. 15s is enough for family use.
  const POLL_MS = 15000;
  const LS_USER = "giftx-user-v3";
  const LS_STATE = "giftx-state-v3";
  const LS_PERSON = "giftx-person-v1";

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  function roomFromUrl() {
    const u = new URL(location.href);
    const q = u.searchParams.get("room");
    if (q && /^[a-zA-Z0-9_-]{8,64}$/.test(q)) return q;
    u.searchParams.set("room", DEFAULT_ROOM);
    history.replaceState(null, "", u.pathname + "?" + u.searchParams.toString());
    return DEFAULT_ROOM;
  }

  // Zo Computer hosts the shared list. Same-origin when served from Zo;
  // GitHub Pages keeps working by pointing at the Zo API host.
  function apiHost() {
    if (typeof window !== "undefined" && window.GIFT_API_HOST != null) return String(window.GIFT_API_HOST);
    const h = location.hostname || "";
    if (h.endsWith("zocomputer.io") || h.endsWith("zo.computer") || h === "localhost" || h === "127.0.0.1") return "";
    return "https://family-gift-francky.zocomputer.io";
  }

  const ROOM = roomFromUrl();
  const API_HOST = apiHost();
  const API = `${API_HOST}/v2/xmas-fc-${ROOM}/state`;
  const AVATAR_API = `${API_HOST}/v2/xmas-fc-${ROOM}/avatars`;

  let user = null;
  let state = null;
  let avatars = { byId: {}, updatedAt: 0 };
  let itemPhotos = { byId: {}, updatedAt: 0 };
  let pendingPhoto = null;
  let pendingForPhoto = null;
  let pendingPhotoJob = null;
  let pendingForPhotoJob = null;
  let pendingEditPhoto = null;
  let pendingEditPhotoJob = null;
  let previewUrls = [];
  let sheetScroll = null;
  let formBusy = false;
  let avatarBusy = false;
  let pollTimer = null;
  let pollBackoffMs = POLL_MS;
  let pendingPush = false;
  let syncingNow = false;
  let writing = false;
  let selectedPersonKey = null;
  let activeOwnerId = null; // which owned list is being edited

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
    let n = String(name || "").trim();
    n = n.replace(/\s+Cheung\s*$/i, "").trim();
    return n || name;
  }

  function roomUrl(extra) {
    const u = new URL(location.href);
    u.hash = "";
    u.search = "";
    u.pathname = u.pathname.replace(/admin\.html$/, "index.html");
    u.searchParams.set("room", ROOM);
    if (extra) Object.entries(extra).forEach(([k, v]) => u.searchParams.set(k, v));
    return u.toString();
  }

  function personalUrl(token) {
    return roomUrl({ login: token });
  }

  function buildSeedState() {
    const seed = window.GIFT_SEED;
    const now = Date.now();
    return {
      version: 4,
      seeded: true,
      admin: { memberId: "m-francky", name: "Francky", setupAt: now },
      members: seed.members.map((m) => ({
        id: m.id,
        name: firstName(m.name),
        loginToken: m.loginToken,
        code: m.code || null,
        isAdmin: !!m.isAdmin,
        isJoint: !!m.isJoint,
        jointOwnerIds: m.jointOwnerIds ? [...m.jointOwnerIds] : null
      })),
      items: seed.items.map((it) => ({
        id: it.id,
        ownerId: it.ownerId,
        ownerName: firstName(it.ownerName),
        name: it.name,
        notes: it.notes || "",
        link: it.link || "",
        photo: it.photo || null,
        private: !!it.private,
        claimedBy: null,
        claimedById: null,
        claimedAt: null,
        sharers: [],
        createdAt: now,
        updatedAt: now
      })),
      updatedAt: now
    };
  }

  function migrateState(raw) {
    const seed = buildSeedState();
    if (!raw || typeof raw !== "object") return seed;

    const s = {
      version: 4,
      seeded: true,
      admin: null,
      removedMemberIds: Array.isArray(raw.removedMemberIds) ? raw.removedMemberIds : [],
      members: Array.isArray(raw.members) ? raw.members.map((m) => ({ ...m })) : [],
      items: Array.isArray(raw.items) ? raw.items.map((i) => ({ ...i })) : [],
      updatedAt: raw.updatedAt || Date.now()
    };

    // Drop phone fields; normalize names
    for (const m of s.members) {
      m.name = firstName(m.name);
      delete m.phone;
      delete m.countryId;
      delete m.placeholder;
      if (!m.loginToken) m.loginToken = makeToken();
      if (!("code" in m) || m.code === "") m.code = m.code || null;
      if (firstName(m.name) === "Francky" && !m.code) m.code = "8197";
      if (!("isJoint" in m)) m.isJoint = false;
      if (!("jointOwnerIds" in m)) m.jointOwnerIds = null;
      if (!("isAdmin" in m)) m.isAdmin = false;
    }

    // Map old Francky id to keep continuity of claims by name
    const oldFrancky = s.members.find((m) => firstName(m.name) === "Francky");
    if (oldFrancky) {
      oldFrancky.isAdmin = true;
      if (!oldFrancky.loginToken) oldFrancky.loginToken = seed.members.find((x) => x.id === "m-francky").loginToken;
      // Prefer stable seed token if missing custom
      const seedTok = seed.members.find((x) => x.name === "Francky");
      if (seedTok && (!oldFrancky.loginToken || oldFrancky.loginToken.length < 10)) oldFrancky.loginToken = seedTok.loginToken;
    }

    // Ensure all seed members exist (by name)
    for (const sm of seed.members) {
      let m = s.members.find((x) => firstName(x.name).toLowerCase() === sm.name.toLowerCase());
      if (!m) {
        // special: jean-luc id
        if (sm.id === "m-jeanluc") m = s.members.find((x) => x.id === "m-jeanluc");
        if (sm.id === "m-william") m = s.members.find((x) => x.id === "m-william");
      }
      if (!m) {
        s.members.push({ ...sm });
      } else {
        m.name = sm.name;
        if (sm.id === "m-jeanluc" || sm.id === "m-william" || sm.id === "m-parents") m.id = sm.id;
        if (!m.loginToken) m.loginToken = sm.loginToken;
        // Keep live login codes; only fill a missing one from seed (never overwrite with null)
        if (!m.code && sm.code) m.code = sm.code;
        // Keep existing stable token if present
        if (sm.isJoint) {
          m.isJoint = true;
          m.jointOwnerIds = [...sm.jointOwnerIds];
        }
        if (sm.isAdmin) m.isAdmin = true;
      }
    }

    // Admin migration from phone-based admin
    if (raw.admin && raw.admin.name) {
      const adm = s.members.find((m) => firstName(m.name) === firstName(raw.admin.name)) ||
        s.members.find((m) => m.isAdmin) ||
        s.members.find((m) => m.name === "Francky");
      if (adm) s.admin = { memberId: adm.id, name: adm.name, setupAt: raw.admin.setupAt || Date.now() };
    } else if (raw.admin && raw.admin.memberId) {
      const adm = s.members.find((m) => m.id === raw.admin.memberId) || s.members.find((m) => m.name === "Francky");
      if (adm) s.admin = { memberId: adm.id, name: adm.name, setupAt: raw.admin.setupAt || Date.now() };
    }
    if (!s.admin) {
      const adm = s.members.find((m) => m.isAdmin) || s.members.find((m) => m.name === "Francky");
      if (adm) s.admin = { memberId: adm.id, name: adm.name, setupAt: Date.now() };
    }

    // Items: keep claims/shares/photos/privacy; fix owner names; drop ownerPhone
    const byId = new Map(s.items.map((i) => [i.id, i]));
    for (const it of s.items) {
      delete it.ownerPhone;
      delete it.claimedByPhone;
      it.ownerName = firstName(it.ownerName);
      if (it.ownerName === "Jean-Luc" || /jean-?luc/i.test(String(it.ownerId))) {
        it.ownerId = "m-jeanluc";
        it.ownerName = "Jean-Luc";
      }
      if (!Array.isArray(it.sharers)) it.sharers = [];
      // migrate sharers phones away — keep name/id if present
      it.sharers = it.sharers.map((sh) => ({
        name: firstName(sh.name),
        memberId: sh.memberId || null
      })).filter((sh) => sh.name);
      if (it.claimedBy) it.claimedBy = firstName(it.claimedBy);
      if (!("claimedById" in it)) it.claimedById = null;
      // try attach claimedById from name
      if (it.claimedBy && !it.claimedById) {
        const cm = s.members.find((m) => m.name.toLowerCase() === it.claimedBy.toLowerCase());
        if (cm) it.claimedById = cm.id;
      }
      if (typeof it.private !== "boolean") it.private = false;
    }

    for (const it of seed.items) {
      if (!byId.has(it.id)) {
        s.items.push({ ...it });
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

    // Ensure Francky seed token if admin member still has old random and we want reportable links —
    // DO NOT rotate existing tokens. Only fill missing.
    for (const sm of seed.members) {
      const m = s.members.find((x) => x.name.toLowerCase() === sm.name.toLowerCase());
      if (m && !m.loginToken) m.loginToken = sm.loginToken;
    }

    return s;
  }

  function saveLocal() {
    try { localStorage.setItem(LS_STATE + ":" + ROOM, JSON.stringify(state)); } catch (_) {}
  }
  function loadLocal() {
    try { return JSON.parse(localStorage.getItem(LS_STATE + ":" + ROOM) || "null"); } catch (_) { return null; }
  }

  let lastStateEtag = null;
  async function fetchRemote({ force = false } = {}) {
    const headers = {};
    // pendingPush must not use 304 — otherwise local-only wishes never flush.
    if (!force && !pendingPush && lastStateEtag) headers["If-None-Match"] = lastStateEtag;
    const res = await fetch(API, { cache: "no-store", headers });
    if (res.status === 304) return undefined; // unchanged
    if (res.status === 404) return null;
    if (res.status === 429) {
      const err = new Error("Server is busy — wait a moment and try again");
      err.code = 429;
      throw err;
    }
    if (!res.ok) throw new Error("fetch " + res.status);
    const et = res.headers.get("ETag");
    if (et) lastStateEtag = et;
    return res.json();
  }
  async function putRemote(next) {
    // Guard: never write inline data-URL gift photos into /state (64KB MantleDB cap).
    if (next && Array.isArray(next.items)) {
      for (const it of next.items) {
        if (isInlineDataPhoto(it.photo)) {
          // Prefer converting to a short ref if we already hosted/cached it.
          if (itemPhotos.byId && itemPhotos.byId[it.id]) {
            it.photo = photoRefFor(it.id);
          } else {
            throw new Error("Photo still uploading — wait a moment and try again");
          }
        }
      }
    }
    const body = JSON.stringify(next);
    // Zo-backed store is not MantleDB 64KB doc cap; keep a generous guard only.
    if (body.length > 500000) {
      throw new Error("List data is too large to save — remove a large photo and try again");
    }
    const res = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    });
    if (!res.ok) {
      if (res.status === 413) throw new Error("Photo/list too large to save");
      if (res.status === 429) {
        const err = new Error("Server is busy — wait a moment and try again");
        err.code = 429;
        throw err;
      }
      throw new Error("put " + res.status);
    }
  }

  function avatarUrl(id) {
    return `${API_HOST}/v2/xmas-fc-${ROOM}/ava/${encodeURIComponent(id)}`;
  }

  function readAvatarPayload(data) {
    if (!data) return null;
    if (typeof data === "string" && data.indexOf("data:image") === 0) return data;
    if (typeof data === "object" && typeof data.data === "string" && data.data.indexOf("data:image") === 0) return data.data;
    return null;
  }

  async function fetchAvatars({ force = false } = {}) {
    const byId = { ...((avatars && avatars.byId) || {}) };
    const ids = new Set(Object.keys(byId));
    if (state && Array.isArray(state.members)) state.members.forEach((m) => ids.add(m.id));
    const missing = [...ids].filter((id) => force || !byId[id]);
    if (!missing.length && !force) return;
    // Combined store only on first load — polling it every 2s trips rate limits.
    if (force || !Object.keys(byId).length) {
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
    }
    const still = missing.filter((id) => !byId[id]);
    await Promise.all(still.map(async (id) => {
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
    // Compatibility wrapper: save each face to its own key so we stay under the 64KB cap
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

  function itemPhotoUrl(id) {
    return `${API_HOST}/v2/xmas-fc-${ROOM}/img/${encodeURIComponent(id)}`;
  }

  function photoRefFor(id) {
    return "mantle-img:" + id;
  }

  function isMantlePhotoRef(photo) {
    return typeof photo === "string" && photo.indexOf("mantle-img:") === 0;
  }

  function isInlineDataPhoto(photo) {
    return typeof photo === "string" && photo.indexOf("data:image") === 0;
  }

  function mantleIdFromRef(photo) {
    if (!isMantlePhotoRef(photo)) return null;
    return photo.slice("mantle-img:".length) || null;
  }

  // Resolve a durable src for <img>. Static photos/* stay as paths.
  // Mantle-hosted gift photos are loaded into itemPhotos (never stored in /state).
  function resolvePhotoSrc(it) {
    if (!it || !it.photo) return null;
    const photo = it.photo;
    if (isInlineDataPhoto(photo)) return photo; // legacy / in-flight only
    if (isMantlePhotoRef(photo)) {
      const id = mantleIdFromRef(photo) || it.id;
      return (itemPhotos.byId && itemPhotos.byId[id]) || null;
    }
    return photo; // photos/w-12.jpg etc.
  }

  function hasPhoto(it) {
    if (!it || !it.photo) return false;
    if (isMantlePhotoRef(it.photo)) return true;
    return !!it.photo;
  }

  async function putItemPhoto(id, dataUrl) {
    if (!id || !dataUrl) throw new Error("Missing photo");
    if (!isInlineDataPhoto(dataUrl)) throw new Error("Invalid photo data");
    // Keep under MantleDB's 64KB/entry cap (JSON wrapper + field names).
    const hardMax = (window.GiftPhoto && window.GiftPhoto.GIFT && window.GiftPhoto.GIFT.hardMaxChars) || 50000;
    if (dataUrl.length > hardMax) {
      throw new Error("That photo is still too large after resizing. Try a different photo or a smaller image.");
    }
    const res = await fetch(itemPhotoUrl(id), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: dataUrl, updatedAt: Date.now() })
    });
    if (!res.ok) {
      throw new Error(res.status === 413
        ? "Photo is too large to save — try a smaller photo"
        : res.status === 429
          ? "Server is busy — wait a moment and try again"
          : "Could not save photo (" + res.status + ")");
    }
    itemPhotos = {
      byId: { ...(itemPhotos.byId || {}), [id]: dataUrl },
      updatedAt: Date.now()
    };
    return photoRefFor(id);
  }

  async function deleteItemPhoto(id) {
    if (!id) return;
    try {
      await fetch(itemPhotoUrl(id), { method: "DELETE" });
    } catch (_) {}
    if (itemPhotos.byId && itemPhotos.byId[id]) {
      const byId = { ...itemPhotos.byId };
      delete byId[id];
      itemPhotos = { byId, updatedAt: Date.now() };
    }
  }

  async function fetchItemPhotos() {
    if (!state || !Array.isArray(state.items)) return;
    const byId = { ...(itemPhotos.byId || {}) };
    const needed = [];
    for (const it of state.items) {
      if (!isMantlePhotoRef(it.photo)) continue;
      const id = mantleIdFromRef(it.photo) || it.id;
      if (!byId[id]) needed.push(id);
    }
    // Also try to recover legacy inline photos by migrating them out of /state
    await Promise.all(needed.map(async (id) => {
      try {
        const res = await fetch(itemPhotoUrl(id), { cache: "no-store" });
        if (!res.ok) return;
        const v = readAvatarPayload(await res.json());
        if (v) byId[id] = v;
      } catch (_) {}
    }));
    itemPhotos = { byId, updatedAt: Date.now() };
  }

  // Move any legacy data:image photos out of the shared /state doc into /img/{id}.
  async function migrateInlinePhotosOutOfState() {
    if (!state || !Array.isArray(state.items)) return false;
    let changed = false;
    for (const it of state.items) {
      if (!isInlineDataPhoto(it.photo)) continue;
      const dataUrl = it.photo;
      // Keep showing it from memory while we try to host it externally.
      itemPhotos = {
        byId: { ...(itemPhotos.byId || {}), [it.id]: dataUrl },
        updatedAt: Date.now()
      };
      try {
        const ref = await putItemPhoto(it.id, dataUrl);
        it.photo = ref;
        it.updatedAt = Date.now();
        changed = true;
      } catch (err) {
        const msg = (err && err.message) || "";
        // Transient errors (429/network): keep inline for now; retry next boot/poll.
        if (/busy|429|network|fetch|Failed/i.test(msg)) {
          console.warn("photo migrate deferred", it.id, msg);
          continue;
        }
        // Photo itself cannot be stored even alone — keep wish, drop only the unbroken-too-large blob
        // after caching so this session still shows it once.
        console.warn("photo migrate failed", it.id, msg);
        it.photo = photoRefFor(it.id);
        it.updatedAt = Date.now();
        changed = true;
      }
    }
    return changed;
  }

  function itemTime(it) {
    if (!it) return 0;
    return Math.max(it.updatedAt || 0, it.createdAt || 0, it.claimedAt || 0);
  }

  function mergeItems(remoteItems, localItems) {
    const map = new Map();
    for (const it of remoteItems || []) {
      if (it && it.id) map.set(it.id, { ...it });
    }
    for (const it of localItems || []) {
      if (!it || !it.id) continue;
      const cur = map.get(it.id);
      if (!cur) map.set(it.id, { ...it });
      else if (itemTime(it) > itemTime(cur)) map.set(it.id, { ...it });
    }
    return [...map.values()];
  }

  function mergeMembers(remoteMembers, localMembers) {
    const map = new Map();
    for (const m of remoteMembers || []) {
      if (m && m.id) map.set(m.id, { ...m });
    }
    for (const m of localMembers || []) {
      if (!m || !m.id) continue;
      const cur = map.get(m.id);
      if (!cur) {
        map.set(m.id, { ...m });
        continue;
      }
      const merged = { ...cur };
      // Never rotate a live token; only fill a missing one.
      if (!merged.loginToken && m.loginToken) merged.loginToken = m.loginToken;
      if (!merged.code && m.code) merged.code = m.code;
      map.set(m.id, merged);
    }
    return [...map.values()];
  }

  function needsPush(remote, merged) {
    if (!remote || !merged) return false;
    const rItems = new Map((remote.items || []).map((i) => [i.id, i]));
    for (const it of merged.items || []) {
      if (!it || !it.id) continue;
      const r = rItems.get(it.id);
      if (!r) return true;
      if (itemTime(it) > itemTime(r)) return true;
    }
    const rMem = new Set((remote.members || []).map((m) => m.id));
    if ((merged.members || []).some((m) => m && m.id && !rMem.has(m.id))) return true;
    return false;
  }

  function mergeStates(remote, local) {
    if (!remote) return local ? structuredClone(local) : null;
    if (!local) return structuredClone(remote);
    const out = structuredClone(remote);
    const removedMembers = new Set(remote.removedMemberIds || []);
    out.members = mergeMembers(remote.members, local.members).filter((member) => !removedMembers.has(member.id));
    out.items = mergeItems(remote.items, local.items);
    if (needsPush(remote, out)) {
      out.updatedAt = Math.max(remote.updatedAt || 0, local.updatedAt || 0, Date.now());
    } else {
      out.updatedAt = remote.updatedAt || local.updatedAt || Date.now();
    }
    return out;
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    clearInterval(pollTimer);
    pollTimer = setTimeout(async () => {
      await poll();
      schedulePoll();
    }, pollBackoffMs);
  }

  function noteBusyOrOffline(err) {
    const busy = !!(err && (err.code === 429 || /busy|429/i.test(err.message || "")));
    pollBackoffMs = Math.min(Math.max(pollBackoffMs * 2, 5000), 60000);
    setSync(
      busy
        ? "Server is busy — will retry shortly. This phone’s copy is still shown."
        : "Can’t reach the shared list. Showing this phone’s copy.",
      { retry: true }
    );
  }

  async function syncWithServer({ reason } = {}) {
    if (syncingNow) return false;
    syncingNow = true;
    if (reason === "retry") setSync("Reconnecting…");
    try {
      let raw = await fetchRemote({ force: reason === "retry" || pendingPush });
      if (raw === undefined) {
        // HTTP 304 — shared list unchanged on the server.
        // If this phone still has unsent local changes, force a full fetch+merge+push.
        if (pendingPush) {
          raw = await fetchRemote({ force: true });
          if (raw === undefined) raw = null;
        } else {
          syncingNow = false;
          pollBackoffMs = POLL_MS;
          setSync("Up to date");
          return true;
        }
      }
      if (raw === null) {
        // Empty room (404). Do not invent a seed write here unless there is no state at all.
        syncingNow = false;
        pollBackoffMs = POLL_MS;
        setSync("Up to date");
        return true;
      }
      const remote = migrateState(raw);
      const merged = migrateState(mergeStates(remote, state));
      // Only write if this phone has items the server lacks or newer field values.
      // pendingPush alone must not force a PUT of an unchanged merge.
      const shouldPush = needsPush(remote, merged);
      state = merged;
      saveLocal();
      if (shouldPush) {
        try {
          await putRemote(state);
          pendingPush = false;
        } catch (err) {
          pendingPush = true;
          syncingNow = false;
          noteBusyOrOffline(err);
          const ok = validateSession(user);
          if (user && !ok) { clearUser(); showLogin(); toast("Signed out — member removed or link changed"); return false; }
          if (ok) user = ok;
          render({ preserveScroll: true });
          return false;
        }
      } else {
        pendingPush = false;
      }
      pollBackoffMs = POLL_MS;
      const ok = validateSession(user);
      if (user && !ok) { clearUser(); showLogin(); toast("Signed out — member removed or link changed"); syncingNow = false; return false; }
      if (ok) user = ok;
      // Avatars/photos only on reconnect or missing faces — not every 2s.
      try { await fetchAvatars({ force: false }); } catch (_) {}
      try { await fetchItemPhotos(); } catch (_) {}
      render({ preserveScroll: true });
      setSync(shouldPush ? "Shared list updated just now" : "Up to date");
      syncingNow = false;
      return true;
    } catch (err) {
      syncingNow = false;
      noteBusyOrOffline(err);
      return false;
    }
  }

  async function initState() {
    let remote = null;
    let fetched = false;
    try {
      remote = await fetchRemote({ force: true });
      if (remote === undefined) {
        // 304 on first load is unexpected; treat as no payload
        remote = null;
        fetched = false;
      } else {
        fetched = true;
      }
    } catch (err) {
      fetched = false;
      noteBusyOrOffline(err);
    }
    const local = loadLocal();
    if (fetched && remote && (remote.seeded || remote.members)) {
      state = migrateState(mergeStates(migrateState(remote), local && migrateState(local)));
    } else if (local) {
      state = migrateState(local);
    } else {
      state = buildSeedState();
    }
    state = migrateState(state);
    const photoMigrated = await migrateInlinePhotosOutOfState();
    saveLocal();
    // Never write a phone copy to the server unless we just successfully read it
    // (read-merge-write). A failed GET + successful PUT could wipe others' items.
    if (fetched && remote && (remote.seeded || remote.members)) {
      if (photoMigrated || needsPush(remote, state)) {
        try {
          state.updatedAt = Date.now();
          await putRemote(state);
          pendingPush = false;
          pollBackoffMs = POLL_MS;
          setSync("Up to date");
        } catch (err) {
          pendingPush = true;
          noteBusyOrOffline(err);
        }
      } else {
        pendingPush = false;
        pollBackoffMs = POLL_MS;
        setSync("Up to date");
      }
    } else if (fetched && !remote) {
      // Genuine empty room — safe to create from seed or local.
      try {
        state.updatedAt = Date.now();
        await putRemote(state);
        pendingPush = false;
        setSync("Up to date");
      } catch (err) {
        pendingPush = true;
        noteBusyOrOffline(err);
      }
    } else {
      pendingPush = true;
    }
    if (fetched) {
      try { await fetchAvatars({ force: true }); } catch (_) {}
      try { await fetchItemPhotos(); } catch (_) {}
    }
  }

  async function mutate(mutator, { retries = 4, requireRemote = false } = {}) {
    writing = true;
    setSync("Saving…");
    for (let i = 0; i < retries; i++) {
      try {
        // Never write unless we just read the shared list — a PUT after a failed GET
        // can overwrite someone else's newer items with this phone's stale copy.
        const raw = await fetchRemote({ force: true });
        if (!raw || !(raw.seeded || raw.members)) {
          throw new Error("Shared list is not reachable");
        }
        const base = migrateState(mergeStates(migrateState(raw), state));
        const next = mutator(structuredClone(base));
        if (next === false) { writing = false; setSync("Up to date"); return false; }
        next.updatedAt = Date.now();
        await putRemote(next);
        pendingPush = false;
        try {
          const again = await fetchRemote({ force: true });
          state = again ? migrateState(mergeStates(migrateState(again), next)) : next;
        } catch (_) { state = next; }
        saveLocal();
        writing = false;
        setSync("Up to date");
        render({ preserveScroll: true });
        return true;
      } catch (err) {
        const busy = !!(err && (err.code === 429 || /busy|429/i.test(err.message || "")));
        await new Promise((r) => setTimeout(r, (busy ? 800 : 120) + i * (busy ? 400 : 100)));
      }
    }
    // Remote save failed. Keep a local copy so own-list wishes are not discarded
    // (claims already used this path; add-wish used to return false and lose the item).
    const next = mutator(structuredClone(state));
    if (next !== false) {
      next.updatedAt = Date.now();
      state = next;
      saveLocal();
      pendingPush = true;
      lastStateEtag = null; // next sync must not 304-skip the flush
      render({ preserveScroll: true });
    }
    writing = false;
    setSync("Saved on this phone — will sync when the shared list is reachable.", { retry: true });
    if (requireRemote) {
      // Caller may toast a connection warning; item is retained locally for merge/push.
      return "local";
    }
    return true;
  }

  function setSync(t, { retry } = {}) {
    const el = $("#sync-status");
    if (el) el.textContent = t;
    const btn = $("#btn-retry-sync");
    if (btn) btn.hidden = !retry;
  }

  function setUploadStatus(el, busy, text) {
    if (!el) return;
    el.hidden = !busy;
    el.innerHTML = busy
      ? `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(text || "Saving…")}</span>`
      : "";
  }

  function setFormBusy(root, busy, text) {
    formBusy = !!busy;
    if (!root) return;
    setUploadStatus(root.querySelector(".upload-status"), busy, text);
    root.querySelectorAll("button, input, textarea, select").forEach((el) => {
      if (el.classList.contains("upload-status") || el.closest(".upload-status")) return;
      el.disabled = !!busy;
    });
  }

  function showLocalPreview(file, img, wrap) {
    if (!file || !img) return;
    const url = URL.createObjectURL(file);
    previewUrls.push(url);
    img.src = url;
    if (wrap) wrap.hidden = false;
  }

  function revokePreviews() {
    for (const url of previewUrls) {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
    previewUrls = [];
  }

  async function waitPhotoJob(job, fallback) {
    if (!job) return fallback;
    try { return await job; }
    catch (err) { throw err; }
  }

  function compressImage(file) {
    if (!window.GiftPhoto || !window.GiftPhoto.compressForUpload) {
      return Promise.reject(new Error("Photo resize is not available — refresh the page"));
    }
    return window.GiftPhoto.compressForUpload(file, "gift");
  }

  function compressAvatar(file) {
    if (!window.GiftPhoto || !window.GiftPhoto.compressForUpload) {
      return Promise.reject(new Error("Photo resize is not available — refresh the page"));
    }
    return window.GiftPhoto.compressForUpload(file, "avatar");
  }

  function initials(name) {
    if (/^parents$/i.test(name || "")) return "P";
    const parts = String(name || "").split(/[\s-]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || "?").slice(0, 2).toUpperCase();
  }

  function avatarInner(member, name) {
    const id = member && member.id;
    const src = id && avatars.byId && avatars.byId[id];
    const label = name || (member && member.name) || "";
    const group = !!(member && member.isJoint) || /^parents$/i.test(label);
    if (src) return `<img src="${escapeHtml(src)}" alt="" />`;
    return `<span class="ini">${escapeHtml(initials(label))}</span>`;
  }

  function avatarFaceClass(member, name) {
    const label = name || (member && member.name) || "";
    return (member && member.isJoint) || /^parents$/i.test(label) ? "avatar-face group" : "avatar-face";
  }

  function memberById(id) { return (state.members || []).find((m) => m.id === id); }
  function memberByName(name) {
    const n = firstName(name).toLowerCase();
    return (state.members || []).find((m) => m.name.toLowerCase() === n);
  }

  function ownedListIds(u) {
    if (!u) return [];
    const ids = [u.memberId];
    for (const m of state.members) {
      if (m.isJoint && Array.isArray(m.jointOwnerIds) && m.jointOwnerIds.includes(u.memberId)) ids.push(m.id);
    }
    return ids;
  }

  function isOwnerOfItem(item, u = user) {
    if (!u) return false;
    return ownedListIds(u).includes(item.ownerId);
  }

  function isRecipientBlind(item, u = user) {
    // owners of the list (including Parents joint owners) must not see claim/share status
    return isOwnerOfItem(item, u);
  }

  function isSurpriseItem(item) {
    if (!item || !item.addedById) return false;
    return !ownedListIds({ memberId: item.addedById, name: item.addedByName || "" }).includes(item.ownerId);
  }

  function isAdder(item, u = user) {
    return !!(u && item && item.addedById === u.memberId);
  }

  function canManageItem(item, u = user) {
    if (!item || !u) return false;
    if (isSurpriseItem(item)) return isAdder(item, u);
    return isOwnerOfItem(item, u);
  }

  function canSeeItemDetails(item, u = user) {
    if (!item || !u) return false;
    if (isSurpriseItem(item)) {
      if (isOwnerOfItem(item, u)) return false;
      if (item.private) return isAdder(item, u);
      return true;
    }
    if (item.private) return isOwnerOfItem(item, u);
    return true;
  }

  function listVisibility(items, u = user) {
    const shown = [];
    let privateCount = 0;
    for (const it of items) {
      if (isSurpriseItem(it) && isOwnerOfItem(it, u)) continue;
      if (canSeeItemDetails(it, u)) shown.push(it);
      else if (it.private) privateCount += 1;
    }
    return { shown, privateCount };
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function participants(item) {
    const list = [];
    if (item.claimedBy) list.push({ name: item.claimedBy, memberId: item.claimedById || null });
    for (const sh of item.sharers || []) {
      if (!list.some((x) => (x.memberId && sh.memberId && x.memberId === sh.memberId) || x.name === sh.name)) {
        list.push({ name: sh.name, memberId: sh.memberId || null });
      }
    }
    return list;
  }

  function isTaken(item) {
    return !!(item.claimedBy || (item.sharers && item.sharers.length));
  }

  function iAmIn(item, u = user) {
    if (!u) return false;
    return participants(item).some((p) => p.memberId === u.memberId || p.name.toLowerCase() === u.name.toLowerCase());
  }

  function statusLabel(item) {
    const parts = participants(item);
    if (!parts.length) return { cls: "open", text: "Available" };
    if ((item.sharers || []).length) return { cls: "shared", text: "Shared · " + parts.map((p) => p.name).join(", ") };
    return { cls: "taken", text: "Taken · " + parts[0].name };
  }

  function persistUser(u) {
    user = u;
    localStorage.setItem(LS_USER + ":" + ROOM, JSON.stringify(u));
  }

  function clearUser() {
    user = null;
    localStorage.removeItem(LS_USER + ":" + ROOM);
  }

  function validateSession(u) {
    if (!u || !u.memberId || !u.loginToken) return null;
    const m = memberById(u.memberId);
    if (!m) return null;
    if (m.loginToken !== u.loginToken) return null;
    return { memberId: m.id, name: m.name, loginToken: m.loginToken };
  }

  function signInMember(m, { cleanUrl } = {}) {
    persistUser({ memberId: m.id, name: m.name, loginToken: m.loginToken });
    activeOwnerId = m.isJoint ? m.id : m.id;
    // If signed in as Angeline/Vincent, default to their personal list
    if (!m.isJoint) activeOwnerId = m.id;
    selectedPersonKey = null;
    if (cleanUrl) {
      const u = new URL(location.href);
      u.searchParams.delete("login");
      u.searchParams.set("room", ROOM);
      history.replaceState(null, "", u.pathname + "?" + u.searchParams.toString());
    }
    showMain();
    toast("Signed in as " + m.name);
  }

  function renderMySwitcher() {
    const box = $("#my-list-switcher");
    const ids = ownedListIds(user);
    if (ids.length <= 1) {
      box.hidden = true;
      box.innerHTML = "";
      activeOwnerId = ids[0] || user.memberId;
      return;
    }
    box.hidden = false;
    if (!ids.includes(activeOwnerId)) activeOwnerId = user.memberId;
    box.innerHTML = ids.map((id) => {
      const m = memberById(id);
      const label = m ? m.name : id;
      return `<button type="button" class="chip ${id === activeOwnerId ? "active" : ""}" data-owner="${escapeHtml(id)}">${escapeHtml(label)}</button>`;
    }).join("");
  }

  function renderMyItems() {
    renderMySwitcher();
    const owner = memberById(activeOwnerId) || memberById(user.memberId);
    $("#my-list-title").textContent = owner && owner.id !== user.memberId
      ? `${owner.name} list`
      : "My wish list";
    $("#my-list-hint").textContent = owner && owner.isJoint
      ? "Gifts for Angeline & Vincent together. You both can edit this list. You won’t see who claimed these gifts."
      : "You always see your private items. You won’t see who claimed or shared your gifts.";

    const box = $("#my-items");
    const mine = state.items.filter((it) => it.ownerId === activeOwnerId && !isSurpriseItem(it));
    if (!mine.length) {
      setHtmlIfChanged(box, `<div class="empty">Tap Add a gift to add your first wish — public or private.</div>`);
    } else {
      setHtmlIfChanged(box, mine.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((it) => {
        // recipient-blind: no claim status
        return `<article class="item ${it.private ? "private-own" : ""}" data-id="${escapeHtml(it.id)}">
        <div class="item-top">
          <h3>${escapeHtml(it.name)}</h3>
          ${it.private ? `<span class="badge private">Private</span>` : `<span class="badge open">On this list</span>`}
        </div>
        ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
        ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
        ${resolvePhotoSrc(it) ? `<div class="photo-frame"><img class="thumb" src="${escapeHtml(resolvePhotoSrc(it))}" alt="" /></div>` : ""}
        <div class="actions">
          <button type="button" class="btn ghost small" data-act="edit">Edit</button>
          <button type="button" class="btn ghost small" data-act="toggle-private">${it.private ? "Make public" : "Make private"}</button>
          <button type="button" class="btn danger small" data-act="delete">Remove</button>
        </div>
      </article>`;
      }).join(""));
    }
    renderAddedForItems();
    updateAddGiftBar();
  }

  function renderAddedForItems() {
    const card = $("#added-for-card");
    const box = $("#added-for-items");
    if (!card || !box) return;
    const mine = state.items.filter((it) => isSurpriseItem(it) && isAdder(it))
      .sort((a, b) => (a.ownerName || "").localeCompare(b.ownerName || "") || (b.createdAt || 0) - (a.createdAt || 0));
    if (!mine.length) {
      card.hidden = true;
      setHtmlIfChanged(box, "");
      return;
    }
    card.hidden = false;
    setHtmlIfChanged(box, mine.map((it) => {
      const st = it.private ? { cls: "private", text: "Private" } : statusLabel(it);
      return `<article class="item ${it.private ? "private-own" : ""}" data-id="${escapeHtml(it.id)}">
        <p class="for-label">Added for ${escapeHtml(firstName(it.ownerName) || "someone")}</p>
        <div class="item-top">
          <h3>${escapeHtml(it.name)}</h3>
          <span class="badge ${st.cls}">${escapeHtml(st.text)}</span>
        </div>
        ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
        ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
        ${resolvePhotoSrc(it) ? `<div class="photo-frame"><img class="thumb" src="${escapeHtml(resolvePhotoSrc(it))}" alt="" /></div>` : ""}
        <div class="actions">
          <button type="button" class="btn ghost small" data-act="edit">Edit</button>
          <button type="button" class="btn ghost small" data-act="toggle-private">${it.private ? "Make public" : "Make private"}</button>
          <button type="button" class="btn danger small" data-act="delete">Remove</button>
        </div>
      </article>`;
    }).join(""));
  }

  function ownerGroups() {
    const byOwner = new Map();
    for (const it of state.items) {
      const key = it.ownerId || it.ownerName;
      if (!byOwner.has(key)) byOwner.set(key, { key, ownerId: it.ownerId, ownerName: firstName(it.ownerName), items: [] });
      byOwner.get(key).items.push(it);
    }
    for (const m of state.members) {
      if (![...byOwner.values()].some((g) => g.ownerId === m.id)) {
        byOwner.set(m.id, { key: m.id, ownerId: m.id, ownerName: m.name, items: [] });
      }
    }
    return [...byOwner.values()].sort((a, b) => a.ownerName.localeCompare(b.ownerName));
  }

  function defaultPersonKey() {
    const groups = ownerGroups();
    const owned = ownedListIds(user);
    const other = groups.find((g) => !owned.includes(g.ownerId));
    return (other || groups[0] || {}).key || null;
  }

  function ensurePersonSelected() {
    const groups = ownerGroups();
    if (selectedPersonKey && groups.some((g) => g.key === selectedPersonKey)) return;
    selectedPersonKey = defaultPersonKey();
  }

  const lastHtml = new WeakMap();
  function setHtmlIfChanged(el, html) {
    if (!el) return false;
    if (lastHtml.get(el) === html) return false;
    el.innerHTML = html;
    lastHtml.set(el, html);
    return true;
  }

  function captureScroll() {
    if (sheetScroll) return { x: sheetScroll.x, y: sheetScroll.y, scrollerLeft: sheetScroll.scrollerLeft };
    const scroller = $("#person-picker");
    return {
      x: window.scrollX,
      y: window.scrollY,
      scrollerLeft: scroller ? scroller.scrollLeft : 0
    };
  }

  function restoreScroll(pos) {
    if (!pos) return;
    if (document.body.classList.contains("sheet-open")) {
      sheetScroll = { x: pos.x, y: pos.y, scrollerLeft: pos.scrollerLeft };
      const scroller = $("#person-picker");
      if (scroller && typeof pos.scrollerLeft === "number") scroller.scrollLeft = pos.scrollerLeft;
      return;
    }
    const apply = () => {
      window.scrollTo(pos.x, pos.y);
      const scroller = $("#person-picker");
      if (scroller && typeof pos.scrollerLeft === "number") scroller.scrollLeft = pos.scrollerLeft;
    };
    apply();
    requestAnimationFrame(apply);
  }

  // Horizontal only — scrollIntoView can yank the page back to the top
  function revealSelectedAvatar() {
    const scroller = $("#person-picker");
    const child = scroller && scroller.querySelector(".avatar-btn.selected");
    if (!scroller || !child) return;
    const c = scroller.getBoundingClientRect();
    const r = child.getBoundingClientRect();
    if (r.left < c.left) scroller.scrollLeft -= (c.left - r.left + 12);
    else if (r.right > c.right) scroller.scrollLeft += (r.right - c.right + 12);
  }

  function rememberPerson(key) {
    selectedPersonKey = key;
    try { localStorage.setItem(LS_PERSON + ":" + ROOM, key || ""); } catch (_) {}
  }

  function restoreRememberedPerson() {
    try {
      const saved = localStorage.getItem(LS_PERSON + ":" + ROOM);
      if (!saved) return;
      const groups = ownerGroups();
      const owned = ownedListIds(user);
      if (groups.some((g) => g.key === saved) && !owned.includes(saved)) selectedPersonKey = saved;
    } catch (_) {}
  }

  function activateTab(tab) {
    $$(".tab").forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $("#panel-mine").hidden = tab !== "mine";
    $("#panel-family").hidden = tab !== "family";
    updateAddGiftBar();
  }

  function renderPersonPicker({ revealSelected } = {}) {
    ensurePersonSelected();
    const box = $("#person-picker");
    const groups = ownerGroups();
    const html = groups.map((g) => {
      const mine = ownedListIds(user).includes(g.ownerId);
      const m = memberById(g.ownerId);
      const sel = g.key === selectedPersonKey;
      return `<button type="button" class="avatar-btn ${sel ? "selected" : ""} ${mine ? "mine" : ""}" data-person="${escapeHtml(g.key)}" role="option" aria-selected="${sel ? "true" : "false"}">
        <span class="${avatarFaceClass(m, g.ownerName)}">${avatarInner(m, g.ownerName)}</span>
        <span class="aname">${escapeHtml(g.ownerName)}${mine ? " · you" : ""}</span>
      </button>`;
    }).join("");
    const sl = box ? box.scrollLeft : 0;
    const changed = setHtmlIfChanged(box, html);
    if (box) box.scrollLeft = sl;
    if (revealSelected) revealSelectedAvatar();
    return changed;
  }

  function surpriseByline(it) {
    if (!isSurpriseItem(it)) return "";
    const who = isAdder(it) ? "you" : firstName(it.addedByName || "someone");
    return `<p class="added-by">Added by ${escapeHtml(who)}</p>`;
  }

  function itemActionsHtml(it) {
    let actions = "";
    if (canManageItem(it)) {
      actions += `<button type="button" class="btn ghost small" data-act="edit">Edit</button>
                  <button type="button" class="btn ghost small" data-act="toggle-private">${it.private ? "Make public" : "Make private"}</button>
                  <button type="button" class="btn danger small" data-act="delete">Remove</button>`;
    }
    if (!it.private && !isOwnerOfItem(it)) {
      if (!isTaken(it)) {
        actions += `<button type="button" class="btn primary small" data-act="claim">I'll get this</button>
                    <button type="button" class="btn ghost small" data-act="share">Share with…</button>`;
      } else if (iAmIn(it)) {
        actions += `<button type="button" class="btn ghost small" data-act="share">Edit share</button>
                    <button type="button" class="btn ghost small" data-act="leave">Leave / unclaim</button>`;
      } else if (!canManageItem(it)) {
        actions += `<span class="muted">Already taken or shared</span>`;
      }
    }
    return actions;
  }

  function updateAddGiftBar() {
    const bar = $("#add-gift-bar");
    const btn = $("#btn-add-gift");
    if (!bar || !btn) return;
    const signedIn = !!(user && state && $("#screen-main") && !$("#screen-main").hidden);
    const onMine = signedIn && $("#panel-mine") && !$("#panel-mine").hidden;
    const onFamily = signedIn && $("#panel-family") && !$("#panel-family").hidden;
    let show = false;
    let mode = "mine";
    let label = "Add a gift";
    if (onMine) {
      show = true;
      mode = "mine";
      const owner = memberById(activeOwnerId) || memberById(user.memberId);
      if (owner && owner.id !== user.memberId) label = "Add a gift to " + owner.name;
    } else if (onFamily) {
      const g = ownerGroups().find((x) => x.key === selectedPersonKey);
      if (g && !ownedListIds(user).includes(g.ownerId)) {
        show = true;
        mode = "for";
        label = "Add a gift for " + g.ownerName;
      }
    }
    btn.dataset.mode = mode;
    if (btn.textContent !== label) btn.textContent = label;
    bar.hidden = !show;
    document.body.classList.toggle("has-add-bar", show);
  }

  function openAddSheet(mode) {
    const dialog = $("#add-dialog");
    if (!dialog) return;
    if (mode === "for") {
      const g = ownerGroups().find((x) => x.key === selectedPersonKey);
      if (!g || ownedListIds(user).includes(g.ownerId)) return;
      $("#form-add").hidden = true;
      $("#form-add-for").hidden = false;
      $("#add-dialog-title").textContent = "Add a gift";
      const hint = $("#add-dialog-hint");
      hint.hidden = false;
      hint.textContent = `${g.ownerName} won’t see this. Other people will, unless you mark it private.`;
      $("#add-for-submit").textContent = `Add for ${g.ownerName}`;
    } else {
      const owner = memberById(activeOwnerId) || memberById(user.memberId);
      if (!owner || !ownedListIds(user).includes(owner.id)) return;
      $("#form-add").hidden = false;
      $("#form-add-for").hidden = true;
      $("#add-dialog-title").textContent = "Add a gift";
      const hint = $("#add-dialog-hint");
      hint.hidden = false;
      hint.textContent = owner.isJoint
        ? "This goes on the Parents list. You both can edit it. You won’t see who claimed it."
        : "You always see your private items. Others only see a private count if you tick private.";
      $("#add-mine-submit").textContent = owner.id !== user.memberId ? `Add to ${owner.name}` : "Add to this list";
    }
    if (!sheetScroll) sheetScroll = captureScroll();
    document.body.style.top = `-${sheetScroll.y}px`;
    document.body.classList.add("sheet-open");
    if (!dialog.open) dialog.showModal();
    const first = mode === "for" ? $("#add-for-name") : $("#item-name");
    if (first) setTimeout(() => first.focus(), 50);
  }

  function closeAddSheet() {
    if (formBusy) return;
    const dialog = $("#add-dialog");
    if (dialog && dialog.open) dialog.close();
  }

  function unlockAddSheet() {
    document.body.classList.remove("sheet-open");
    document.body.style.top = "";
    const pos = sheetScroll;
    sheetScroll = null;
    if (pos) restoreScroll(pos);
  }

  function renderPersonList(key) {
    const g = ownerGroups().find((x) => x.key === key);
    const header = $("#person-list-header");
    const body = $("#person-list-body");
    if (!g) {
      setHtmlIfChanged(header, "");
      setHtmlIfChanged(body, `<div class="empty">Person not found.</div>`);
      updateAddGiftBar();
      return;
    }
    const mine = ownedListIds(user).includes(g.ownerId);
    if (mine) {
      setHtmlIfChanged(header, `<article class="card person-card">
        <h2>${escapeHtml(g.ownerName)} <span class="muted">(your list)</span></h2>
        <p class="count">Open <strong>My lists</strong> to edit. Claim/share status stays hidden so gifts are a surprise.</p>
      </article>`);
      setHtmlIfChanged(body, "");
      updateAddGiftBar();
      return;
    }
    const { shown, privateCount } = listVisibility(g.items);
    const available = shown.filter((i) => !i.private && !isTaken(i)).length;
    const claimed = shown.filter((i) => !i.private && isTaken(i)).length;
    const head = `<article class="card person-card">
      <h2>${escapeHtml(g.ownerName)}</h2>
      <p class="count">${available} available · ${claimed} claimed/shared${privateCount ? ` · ${privateCount} private` : ""}</p>
    </article>`;
    setHtmlIfChanged(header, head);
    updateAddGiftBar();
    let html = `<div class="items">`;
    if (!shown.length && !privateCount) html += `<div class="empty">No wishes yet.</div>`;
    html += shown.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0)).map((it) => {
      const st = it.private ? { cls: "private", text: "Private" } : statusLabel(it);
      return `<article class="item ${it.private ? "private-own" : ""}" data-id="${escapeHtml(it.id)}">
        <div class="item-top"><h3>${escapeHtml(it.name)}</h3><span class="badge ${st.cls}">${escapeHtml(st.text)}</span></div>
        ${surpriseByline(it)}
        ${it.notes ? `<p class="notes">${escapeHtml(it.notes)}</p>` : ""}
        ${it.link ? `<p class="meta"><a class="linkish" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">Open link</a></p>` : ""}
        ${resolvePhotoSrc(it) ? `<div class="photo-frame"><img class="thumb" src="${escapeHtml(resolvePhotoSrc(it))}" alt="" /></div>` : ""}
        <div class="actions">${itemActionsHtml(it)}</div>
      </article>`;
    }).join("");
    if (privateCount) html += `<div class="private-placeholder">${privateCount} private item${privateCount === 1 ? "" : "s"}</div>`;
    html += `</div>`;
    setHtmlIfChanged(body, html);
  }

  function renderFamily({ revealSelected } = {}) {
    ensurePersonSelected();
    const view = $("#person-list-view");
    if (view) view.hidden = false;
    renderPersonPicker({ revealSelected: !!revealSelected });
    if (selectedPersonKey) renderPersonList(selectedPersonKey);
    else updateAddGiftBar();
  }

  function isAdminUser() {
    return !!(user && state.admin && state.admin.memberId === user.memberId);
  }

  function render({ preserveScroll, revealSelected } = {}) {
    if (!user || !state) return;
    const pos = preserveScroll ? captureScroll() : null;
    $("#display-name").textContent = user.name;
    const ownFace = $("#own-avatar-face");
    if (ownFace && !avatarBusy) {
      const me = memberById(user.memberId);
      ownFace.className = avatarFaceClass(me, user.name);
      const inner = avatarInner(me, user.name);
      if (ownFace.innerHTML !== inner) ownFace.innerHTML = inner;
    }
    $("#btn-share-link").hidden = false;
    $("#btn-logout").hidden = false;
    $("#link-admin").hidden = !isAdminUser();
    $("#link-admin").href = `admin.html?room=${encodeURIComponent(ROOM)}`;
    renderMyItems();
    renderFamily({ revealSelected: !!revealSelected });
    updateAddGiftBar();
    if (pos) restoreScroll(pos);
  }

  function openEveryone() {
    restoreRememberedPerson();
    const owned = ownedListIds(user);
    if (!selectedPersonKey || owned.includes(selectedPersonKey)) selectedPersonKey = defaultPersonKey();
    activateTab("family");
    render({ revealSelected: true });
  }

  function showMain() {
    $("#screen-login").hidden = true;
    $("#screen-main").hidden = false;
    openEveryone();
  }
  function showLogin() {
    $("#screen-login").hidden = false;
    $("#screen-main").hidden = true;
    $("#btn-share-link").hidden = true;
    $("#btn-logout").hidden = true;
    $("#link-admin").hidden = true;
    updateAddGiftBar();
  }

  async function onLogin() {
    const name = firstName($("#input-name").value);
    const code = ($("#input-code").value || "").trim();
    if (!name) { toast("Enter your first name"); return; }
    const m = memberByName(name);
    if (!m) { toast("Name not found — ask Francky for your link"); return; }
    if (m.code) {
      if (!code) { toast("Enter your login code, or use your personal link"); return; }
      if (String(m.code).trim() !== code) { toast("Wrong login code"); return; }
    } else {
      if (!code) { toast("Use your personal WhatsApp link, or ask Francky for a code"); return; }
      toast("No backup code is set for this person — use the personal link");
      return;
    }
    signInMember(m);
  }

  async function onAdd(e) {
    e.preventDefault();
    if (formBusy) return;
    const name = ($("#item-name").value || "").trim();
    if (!name) return;
    const ownerId = activeOwnerId || user.memberId;
    const owner = memberById(ownerId);
    if (!ownedListIds(user).includes(ownerId)) { toast("You can’t edit that list"); return; }
    const sheet = $("#add-dialog");
    const hasPhoto = !!($("#item-photo").files && $("#item-photo").files[0]) || !!pendingPhoto || !!pendingPhotoJob;
    setFormBusy(sheet, true, hasPhoto ? "Preparing photo…" : "Saving…");
    try {
      if (pendingPhotoJob) {
        pendingPhoto = await waitPhotoJob(pendingPhotoJob, pendingPhoto);
        pendingPhotoJob = null;
      }
      let photoData = pendingPhoto;
      const itemId = uid("i");
      let photo = null;
      if (photoData) {
        setFormBusy(sheet, true, "Uploading photo…");
        photo = await putItemPhoto(itemId, photoData);
      } else {
        setFormBusy(sheet, true, "Saving…");
      }
      const ok = await mutate((s) => {
        s.items.push({
          id: itemId,
          ownerId,
          ownerName: owner ? owner.name : user.name,
          name,
          notes: ($("#item-notes").value || "").trim(),
          link: ($("#item-link").value || "").trim(),
          photo,
          private: $("#item-private").checked,
          claimedBy: null,
          claimedById: null,
          claimedAt: null,
          sharers: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        });
        return s;
      }, { requireRemote: true });
      if (!ok) {
        if (photo) { try { await deleteItemPhoto(itemId); } catch (_) {} }
        setFormBusy(sheet, false);
        toast("Could not save. Check your connection and try again.");
        return;
      }
      $("#form-add").reset();
      pendingPhoto = null;
      pendingPhotoJob = null;
      $("#photo-preview-wrap").hidden = true;
      revokePreviews();
      setFormBusy(sheet, false);
      closeAddSheet();
      if (ok === "local") toast("Saved on this phone — tap Try now if it doesn’t appear for others yet");
      else toast(photo ? "Photo uploaded" : "Wish added");
    } catch (err) {
      setFormBusy(sheet, false);
      toast(err.message || "Could not save. Try again.");
    }
  }

  async function onAddFor(e) {
    e.preventDefault();
    if (formBusy) return;
    const name = ($("#add-for-name").value || "").trim();
    if (!name) return;
    const g = ownerGroups().find((x) => x.key === selectedPersonKey);
    if (!g) { toast("Pick someone first"); return; }
    if (ownedListIds(user).includes(g.ownerId)) {
      toast("Add to your own list from My lists");
      return;
    }
    const owner = memberById(g.ownerId);
    const sheet = $("#add-dialog");
    const hasPhoto = !!($("#add-for-photo").files && $("#add-for-photo").files[0]) || !!pendingForPhoto || !!pendingForPhotoJob;
    setFormBusy(sheet, true, hasPhoto ? "Preparing photo…" : "Saving…");
    try {
      if (pendingForPhotoJob) {
        pendingForPhoto = await waitPhotoJob(pendingForPhotoJob, pendingForPhoto);
        pendingForPhotoJob = null;
      }
      let photoData = pendingForPhoto;
      const itemId = uid("i");
      let photo = null;
      if (photoData) {
        setFormBusy(sheet, true, "Uploading photo…");
        photo = await putItemPhoto(itemId, photoData);
      } else {
        setFormBusy(sheet, true, "Saving…");
      }
      const ok = await mutate((s) => {
        s.items.push({
          id: itemId,
          ownerId: g.ownerId,
          ownerName: owner ? owner.name : g.ownerName,
          name,
          notes: ($("#add-for-notes").value || "").trim(),
          link: ($("#add-for-link").value || "").trim(),
          photo,
          private: $("#add-for-private").checked,
          addedById: user.memberId,
          addedByName: user.name,
          claimedBy: null,
          claimedById: null,
          claimedAt: null,
          sharers: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        });
        return s;
      }, { requireRemote: true });
      if (!ok) {
        if (photo) { try { await deleteItemPhoto(itemId); } catch (_) {} }
        setFormBusy(sheet, false);
        toast("Could not save. Check your connection and try again.");
        return;
      }
      $("#form-add-for").reset();
      pendingForPhoto = null;
      pendingForPhotoJob = null;
      $("#add-for-preview-wrap").hidden = true;
      revokePreviews();
      setFormBusy(sheet, false);
      closeAddSheet();
      if (ok === "local") toast("Saved on this phone — tap Try now if it doesn’t appear for others yet");
      else toast(photo ? "Photo uploaded" : "Added for " + (owner ? owner.name : g.ownerName));
    } catch (err) {
      setFormBusy(sheet, false);
      toast(err.message || "Could not save. Try again.");
    }
  }

  async function claimItem(id) {
    const ok = await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (isOwnerOfItem(it) || !canSeeItemDetails(it)) { toast("You can’t claim this item"); return false; }
      if (it.private) { toast("That item is private"); return false; }
      if (isTaken(it)) { toast("Already taken or shared"); return false; }
      it.claimedBy = user.name;
      it.claimedById = user.memberId;
      it.claimedAt = Date.now();
      it.sharers = [];
      it.updatedAt = Date.now();
      return s;
    });
    const it = state.items.find((x) => x.id === id);
    if (it && it.claimedById && it.claimedById !== user.memberId) toast("Someone else got there first");
    else if (ok) toast("Claimed");
  }

  function openShareDialog(id) {
    const it = state.items.find((x) => x.id === id);
    if (!it || isOwnerOfItem(it) || it.private) return;
    if (isTaken(it) && !iAmIn(it)) { toast("Already taken or shared"); return; }
    $("#share-item-id").value = id;
    const candidates = state.members.filter((m) =>
      m.id !== user.memberId &&
      !m.isJoint &&
      !isOwnerOfItem(it, { memberId: m.id, name: m.name })
    );
    const current = new Set((it.sharers || []).map((s) => s.memberId || s.name));
    $("#share-member-list").innerHTML = candidates.length
      ? candidates.map((m) => `<label class="check"><input type="checkbox" value="${escapeHtml(m.id)}" data-name="${escapeHtml(m.name)}" ${(current.has(m.id) || current.has(m.name)) ? "checked" : ""}/><span>${escapeHtml(m.name)}</span></label>`).join("")
      : `<div class="empty">No other people to share with yet.</div>`;
    $("#share-dialog").showModal();
  }

  async function saveShare(e) {
    e.preventDefault();
    const id = $("#share-item-id").value;
    const picks = $$("#share-member-list input[type=checkbox]:checked").map((el) => ({
      memberId: el.value, name: el.dataset.name
    }));
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it) return false;
      if (isOwnerOfItem(it) || it.private) return false;
      if (isTaken(it) && !iAmIn(it)) { toast("Already taken or shared"); return false; }
      it.claimedBy = user.name;
      it.claimedById = user.memberId;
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
      if (!iAmIn(it)) return false;
      it.sharers = (it.sharers || []).filter((p) => p.memberId !== user.memberId && p.name !== user.name);
      if (it.claimedById === user.memberId || it.claimedBy === user.name) {
        if (it.sharers.length) {
          const next = it.sharers.shift();
          it.claimedBy = next.name;
          it.claimedById = next.memberId;
        } else {
          it.claimedBy = null;
          it.claimedById = null;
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
    const existing = state.items.find((x) => x.id === id);
    const ok = await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !canManageItem(it)) return false;
      s.items = s.items.filter((x) => x.id !== id);
      return s;
    });
    if (ok && existing && (isMantlePhotoRef(existing.photo) || isInlineDataPhoto(existing.photo))) {
      try { await deleteItemPhoto(id); } catch (_) {}
    }
  }

  async function togglePrivate(id) {
    await mutate((s) => {
      const it = s.items.find((x) => x.id === id);
      if (!it || !canManageItem(it)) return false;
      it.private = !it.private;
      it.updatedAt = Date.now();
      return s;
    });
  }

  function openEdit(id) {
    const it = state.items.find((x) => x.id === id);
    if (!it || !canManageItem(it)) return;
    $("#edit-id").value = it.id;
    $("#edit-name").value = it.name;
    $("#edit-notes").value = it.notes || "";
    $("#edit-link").value = it.link || "";
    $("#edit-private").checked = !!it.private;
    const privLabel = $("#edit-private") && $("#edit-private").closest("label") && $("#edit-private").closest("label").querySelector("span");
    if (privLabel) {
      privLabel.textContent = isSurpriseItem(it)
        ? "Private — only you can see this"
        : "Private item";
    }
    $("#edit-clear-photo").checked = false;
    $("#edit-photo").value = "";
    pendingEditPhoto = null;
    pendingEditPhotoJob = null;
    const wrap = $("#edit-photo-preview-wrap");
    if (wrap) wrap.hidden = true;
    if ($("#edit-photo-preview")) $("#edit-photo-preview").removeAttribute("src");
    setFormBusy($("#edit-dialog"), false);
    $("#edit-dialog").showModal();
  }

  async function saveEdit(e) {
    e.preventDefault();
    if (formBusy) return;
    const id = $("#edit-id").value;
    const name = ($("#edit-name").value || "").trim();
    if (!name) return;
    const dlg = $("#edit-dialog");
    const file = $("#edit-photo").files && $("#edit-photo").files[0];
    const hasPhoto = !!file || !!pendingEditPhoto || !!pendingEditPhotoJob;
    setFormBusy(dlg, true, hasPhoto ? "Preparing photo…" : "Saving…");
    try {
      if (pendingEditPhotoJob) {
        pendingEditPhoto = await waitPhotoJob(pendingEditPhotoJob, pendingEditPhoto);
        pendingEditPhotoJob = null;
      }
      let newPhotoData = pendingEditPhoto;
      if (!newPhotoData && file) newPhotoData = await compressImage(file);
      let newPhotoRef = null;
      const clearPhoto = $("#edit-clear-photo").checked;
      if (newPhotoData) {
        setFormBusy(dlg, true, "Uploading photo…");
        newPhotoRef = await putItemPhoto(id, newPhotoData);
      } else {
        setFormBusy(dlg, true, "Saving…");
      }
      const ok = await mutate((s) => {
        const it = s.items.find((x) => x.id === id);
        if (!it || !canManageItem(it)) return false;
        it.name = name;
        it.notes = ($("#edit-notes").value || "").trim();
        it.link = ($("#edit-link").value || "").trim();
        it.private = $("#edit-private").checked;
        if (clearPhoto && !newPhotoRef) {
          it.photo = null;
        }
        if (newPhotoRef) it.photo = newPhotoRef;
        it.updatedAt = Date.now();
        return s;
      }, { requireRemote: true });
      if (ok && clearPhoto && !newPhotoRef) {
        try { await deleteItemPhoto(id); } catch (_) {}
      }
      if (!ok) {
        setFormBusy(dlg, false);
        toast("Could not save. Check your connection and try again.");
        return;
      }
      pendingEditPhoto = null;
      pendingEditPhotoJob = null;
      setFormBusy(dlg, false);
      $("#edit-dialog").close();
      toast(newPhotoRef ? "Photo uploaded" : "Saved");
    } catch (err) {
      setFormBusy(dlg, false);
      toast(err.message || "Could not save. Try again.");
    }
  }

  async function poll() {
    if (writing || avatarBusy || !user || syncingNow) return;
    await syncWithServer();
  }

  async function boot() {
    $$(".tab").forEach((btn) => btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      activateTab(tab);
      if (tab === "family") {
        restoreRememberedPerson();
        const owned = ownedListIds(user);
        if (!selectedPersonKey || owned.includes(selectedPersonKey)) selectedPersonKey = defaultPersonKey();
        renderFamily({ revealSelected: true });
      }
    }));

    $("#item-photo").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      showLocalPreview(file, $("#photo-preview"), $("#photo-preview-wrap"));
      pendingPhoto = null;
      pendingPhotoJob = compressImage(file).then((data) => {
        pendingPhoto = data;
        if (data) $("#photo-preview").src = data;
        return data;
      }).catch((err) => {
        pendingPhoto = null;
        pendingPhotoJob = null;
        toast(err.message || "Photo failed");
        throw err;
      });
    });
    $("#btn-clear-photo").addEventListener("click", () => {
      pendingPhoto = null; pendingPhotoJob = null; $("#item-photo").value = ""; $("#photo-preview-wrap").hidden = true;
    });

    $("#btn-login").addEventListener("click", onLogin);
    ["input-name", "input-code"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("keydown", (e) => { if (e.key === "Enter") onLogin(); });
    });

    $("#add-for-photo").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      showLocalPreview(file, $("#add-for-preview"), $("#add-for-preview-wrap"));
      pendingForPhoto = null;
      pendingForPhotoJob = compressImage(file).then((data) => {
        pendingForPhoto = data;
        if (data) $("#add-for-preview").src = data;
        return data;
      }).catch((err) => {
        pendingForPhoto = null;
        pendingForPhotoJob = null;
        toast(err.message || "Photo failed");
        throw err;
      });
    });
    $("#btn-clear-for-photo").addEventListener("click", () => {
      pendingForPhoto = null; pendingForPhotoJob = null; $("#add-for-photo").value = ""; $("#add-for-preview-wrap").hidden = true;
    });
    $("#edit-photo").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      $("#edit-clear-photo").checked = false;
      showLocalPreview(file, $("#edit-photo-preview"), $("#edit-photo-preview-wrap"));
      pendingEditPhoto = null;
      pendingEditPhotoJob = compressImage(file).then((data) => {
        pendingEditPhoto = data;
        if (data) $("#edit-photo-preview").src = data;
        return data;
      }).catch((err) => {
        pendingEditPhoto = null;
        pendingEditPhotoJob = null;
        toast(err.message || "Photo failed");
        throw err;
      });
    });
    $("#form-add").addEventListener("submit", onAdd);
    $("#form-add-for").addEventListener("submit", onAddFor);
    $("#btn-add-gift").addEventListener("click", () => {
      openAddSheet($("#btn-add-gift").dataset.mode || "mine");
    });
    $("#btn-add-close").addEventListener("click", closeAddSheet);
    $("#add-dialog").addEventListener("close", unlockAddSheet);
    $("#add-dialog").addEventListener("cancel", (e) => { e.preventDefault(); closeAddSheet(); });
    $("#add-dialog").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeAddSheet();
    });
    $("#form-edit").addEventListener("submit", saveEdit);
    $("#btn-edit-cancel").addEventListener("click", () => { if (!formBusy) $("#edit-dialog").close(); });
    $("#form-share").addEventListener("submit", saveShare);
    $("#btn-share-cancel").addEventListener("click", () => $("#share-dialog").close());
    $("#btn-logout").addEventListener("click", () => { clearUser(); showLogin(); toast("Signed out"); });
    $("#btn-share-link").addEventListener("click", async () => {
      const url = roomUrl();
      try { await navigator.clipboard.writeText(url); toast("Family link copied"); }
      catch (_) { prompt("Copy this link:", url); }
    });
    $("#my-list-switcher").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-owner]");
      if (!btn) return;
      activeOwnerId = btn.dataset.owner;
      renderMyItems();
    });
    async function saveOwnAvatar(file) {
      if (!file || !user || avatarBusy) return;
      const face = $("#own-avatar-face");
      const prevHtml = face ? face.innerHTML : "";
      const prevClass = face ? face.className : "";
      const preview = URL.createObjectURL(file);
      avatarBusy = true;
      if (face) {
        face.classList.add("uploading");
        face.innerHTML = `<img src="${preview}" alt="" />`;
      }
      if ($("#btn-own-avatar")) $("#btn-own-avatar").disabled = true;
      setUploadStatus($("#own-avatar-status"), true, "Preparing photo…");
      try {
        const data = await compressAvatar(file);
        if (data) {
          const faceNow = $("#own-avatar-face");
          if (faceNow) faceNow.innerHTML = `<img src="${data}" alt="" />`;
        }
        setUploadStatus($("#own-avatar-status"), true, "Uploading photo…");
        await fetchAvatars();
        const next = { byId: { ...(avatars.byId || {}), [user.memberId]: data }, updatedAt: Date.now() };
        await putAvatars(next);
        avatarBusy = false;
        setUploadStatus($("#own-avatar-status"), false);
        if ($("#btn-own-avatar")) $("#btn-own-avatar").disabled = false;
        try { URL.revokeObjectURL(preview); } catch (_) {}
        render();
        toast("Photo uploaded");
      } catch (err) {
        avatarBusy = false;
        if (face) {
          face.className = prevClass;
          face.innerHTML = prevHtml;
        }
        setUploadStatus($("#own-avatar-status"), false);
        if ($("#btn-own-avatar")) $("#btn-own-avatar").disabled = false;
        try { URL.revokeObjectURL(preview); } catch (_) {}
        toast(err.message || "Could not upload photo. Try again.");
      }
    }
    $("#btn-own-avatar") && $("#btn-own-avatar").addEventListener("click", () => {
      if (avatarBusy) return;
      $("#own-avatar-file").click();
    });
    $("#own-avatar-file") && $("#own-avatar-file").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      saveOwnAvatar(file);
    });
    $("#person-picker").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-person]");
      if (!btn) return;
      const next = btn.dataset.person;
      const changed = next !== selectedPersonKey;
      rememberPerson(next);
      const pos = captureScroll();
      renderFamily({ revealSelected: true });
      if (changed) {
        const scroller = $("#person-picker");
        const top = scroller ? (scroller.getBoundingClientRect().top + window.scrollY - 8) : 0;
        window.scrollTo(0, Math.max(0, top));
      } else {
        restoreScroll(pos);
      }
    });
    function onItemAct(e) {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const id = btn.closest("[data-id]")?.dataset.id;
      if (!id) return;
      if (btn.dataset.act === "edit") openEdit(id);
      if (btn.dataset.act === "delete") deleteItem(id);
      if (btn.dataset.act === "toggle-private") togglePrivate(id);
      if (btn.dataset.act === "claim") claimItem(id);
      if (btn.dataset.act === "share") openShareDialog(id);
      if (btn.dataset.act === "leave") leaveItem(id);
    }
    $("#my-items").addEventListener("click", onItemAct);
    $("#added-for-items").addEventListener("click", onItemAct);
    $("#person-list-body").addEventListener("click", onItemAct);

    const retryBtn = $("#btn-retry-sync");
    if (retryBtn) {
      retryBtn.addEventListener("click", async () => {
        if (writing || syncingNow) return;
        pollBackoffMs = POLL_MS;
        await syncWithServer({ reason: "retry" });
        schedulePoll();
      });
    }
    window.addEventListener("online", () => {
      if (writing || syncingNow) return;
      pollBackoffMs = POLL_MS;
      syncWithServer({ reason: "retry" }).then(() => schedulePoll());
    });

    setSync("Loading…");
    await initState();

    // Magic link login
    const params = new URLSearchParams(location.search);
    const loginTok = params.get("login");
    if (loginTok) {
      const m = state.members.find((x) => x.loginToken === loginTok);
      if (m) {
        signInMember(m, { cleanUrl: true });
        schedulePoll();
        return;
      }
      toast("Login link not recognised");
    }

    try {
      const saved = JSON.parse(localStorage.getItem(LS_USER + ":" + ROOM) || "null");
      const ok = validateSession(saved);
      if (ok) {
        user = ok;
        activeOwnerId = user.memberId;
        showMain();
      } else {
        if (saved) clearUser();
        showLogin();
      }
    } catch (_) { showLogin(); }

    schedulePoll();
  }

  boot();
})();
