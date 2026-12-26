(function () {
  "use strict";

  const CFG = window.SQUAD_CONFIG;
  const MEMBERS = CFG.members || [];
  const MEMBER_MAP = Object.fromEntries(MEMBERS.map((m) => [m.id, m]));

  const LS_ME = "squadslot_me";
  const LS_ME_LOCKED = "squadslot_me_locked";
  const LS_DEVICE = "squadslot_device_id";
  const LS_PIN = "squadslot_pin_ok";
  const LS_STATE = "squadslot_state_v1";
  const LS_NOTIFY = "squadslot_notify";
  const LS_DISMISSED_NUDGE = "squadslot_dismissed_nudge";

  const DEFAULT_STATE = {
    currentSession: null, // { userId, startedAt, durationMin, tag, note }
    queue: [],            // [{ userId, joinedAt }]
    history: [],          // [{ id, type, userId, actorId, durationMs, text, ts }]
    stats: {},            // { [userId]: { totalMs, sessions, lastPlayedAt } }
    nudge: null,          // { id, fromId, toId, ts }
    claimedNames: {}      // { [userId]: { deviceId, claimedAt } }
  };

  let state = structuredClone(DEFAULT_STATE);
  let serverOffsetMs = 0;
  let dbRef = null;
  let mode = "local"; // "local" | "firebase"
  let fbConnected = false;
  let channel = null;
  let deviceId = localStorage.getItem(LS_DEVICE) || "";
  if (!deviceId) {
    deviceId = `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(LS_DEVICE, deviceId);
  }
  let meId = localStorage.getItem(LS_ME) || "";
  if (meId && !MEMBER_MAP[meId]) {
    meId = "";
    localStorage.removeItem(LS_ME);
    localStorage.removeItem(LS_ME_LOCKED);
  }
  let isIdentityLocked = Boolean(meId);
  let pendingIdentityId = "";
  let pendingIdentityCallback = null;
  let hasSyncedLegacyClaim = false;

  // Check-in modal selection state
  let selectedDuration = 60;
  let selectedTag = (CFG.statusTags && CFG.statusTags[0]) || "Playing";
  let lastNotifiedSessionKey = "";
  let lastNotifiedNudgeId = "";
  let timerInterval = null;
  let tickCount = 0;
  let turnBannerUserId = null;

  const $ = (id) => document.getElementById(id);
  const now = () => Date.now() + serverOffsetMs;

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDurationHMS(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
  }

  function formatShortDuration(ms) {
    const totalMin = Math.max(0, Math.floor(ms / 60000));
    if (totalMin < 1) return "<1m";
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0) return `${m}m`;
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
  }

  function formatClock(ts) {
    if (!ts) return "--:--";
    return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function formatRelative(ts) {
    if (!ts) return "never";
    const diffSec = Math.floor((now() - ts) / 1000);
    if (diffSec < 15) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  function normalizeState(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const rawClaimed = s.claimedNames && typeof s.claimedNames === "object" ? s.claimedNames : {};
    const claimedNames = {};
    Object.keys(rawClaimed).forEach((k) => {
      if (MEMBER_MAP[k] && rawClaimed[k] && typeof rawClaimed[k] === "object") {
        claimedNames[k] = rawClaimed[k];
      }
    });
    return {
      currentSession: s.currentSession && MEMBER_MAP[s.currentSession.userId] ? s.currentSession : null,
      queue: Array.isArray(s.queue)
        ? s.queue.filter((q) => q && MEMBER_MAP[q.userId])
        : [],
      history: Array.isArray(s.history) ? s.history : [],
      stats: s.stats && typeof s.stats === "object" ? s.stats : {},
      nudge: s.nudge && MEMBER_MAP[s.nudge.fromId] ? s.nudge : null,
      claimedNames
    };
  }

  function uid() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // ---------- Toasts & Notifications ----------
  function toast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("toast-container").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  function notificationsEnabled() {
    return (
      "Notification" in window &&
      Notification.permission === "granted" &&
      localStorage.getItem(LS_NOTIFY) === "1"
    );
  }

  function sendBrowserNotification(title, body) {
    if (!notificationsEnabled()) return;
    try {
      new Notification(title, { body, icon: "./icon.svg" });
    } catch {
      // Ignore environments blocking direct Notification constructor
    }
  }

  function sendDiscordWebhook(message) {
    const url = (CFG.discordWebhookUrl || "").trim();
    if (!url) return;
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message, username: CFG.appTitle || "SquadSlot" })
    }).catch(() => {});
  }

  // ---------- Persistence / Sync ----------
  function loadLocalState() {
    try {
      const raw = localStorage.getItem(LS_STATE);
      if (raw) return normalizeState(JSON.parse(raw));
    } catch {
      // Fallback to default
    }
    return structuredClone(DEFAULT_STATE);
  }

  function saveLocalState(nextState) {
    const normalized = normalizeState(nextState);
    try {
      localStorage.setItem(LS_STATE, JSON.stringify(normalized));
    } catch {
      // Ignore quota errors
    }
    if (channel) channel.postMessage(normalized);
    applyIncomingState(normalized, false);
  }

  async function mutateState(updater) {
    if (mode === "firebase" && dbRef) {
      let resultInfo = null;
      await dbRef.transaction((current) => {
        const draft = normalizeState(current);
        const out = updater(draft);
        if (out && out.__abort) {
          resultInfo = out;
          return undefined; // Abort transaction
        }
        resultInfo = out || { ok: true };
        return draft;
      });
      return resultInfo || { ok: false, reason: "Transaction aborted" };
    }

    const draft = normalizeState(structuredClone(state));
    const out = updater(draft);
    if (out && out.__abort) return out;
    saveLocalState(draft);
    return out || { ok: true };
  }

  function pushHistory(draft, entry) {
    const max = CFG.maxHistory || 40;
    draft.history.unshift({
      id: uid(),
      ts: now(),
      ...entry
    });
    if (draft.history.length > max) {
      draft.history = draft.history.slice(0, max);
    }
  }

  function recordStats(draft, userId, durationMs, endedAt) {
    if (!userId || !MEMBER_MAP[userId]) return;
    if (!draft.stats[userId]) {
      draft.stats[userId] = { totalMs: 0, sessions: 0, lastPlayedAt: null };
    }
    draft.stats[userId].totalMs += Math.max(0, durationMs);
    draft.stats[userId].sessions += 1;
    draft.stats[userId].lastPlayedAt = endedAt;
  }

  // ---------- Core Actions ----------
  function ensureIdentity(callback) {
    if (meId && MEMBER_MAP[meId]) {
      callback();
      return;
    }
    openIdentityModal(callback);
  }

  async function checkIn({ durationMin, tag, note, allowTakeover = false }) {
    const me = MEMBER_MAP[meId];
    if (!me) return;

    const res = await mutateState((draft) => {
      const t = now();
      let displaced = null;
      if (draft.currentSession && draft.currentSession.userId !== me.id) {
        if (!allowTakeover) {
          const holder = MEMBER_MAP[draft.currentSession.userId]?.name || "Someone";
          return { __abort: true, reason: `${holder} just logged in before you!` };
        }
        displaced = draft.currentSession;
        const elapsed = t - displaced.startedAt;
        recordStats(draft, displaced.userId, elapsed, t);
      }

      // Remove self from queue if present
      draft.queue = draft.queue.filter((q) => q.userId !== me.id);
      draft.currentSession = {
        userId: me.id,
        startedAt: t,
        durationMin: durationMin || null,
        tag: tag || "Playing",
        note: (note || "").trim().slice(0, 60)
      };
      draft.nudge = null;

      if (displaced) {
        const prevName = MEMBER_MAP[displaced.userId]?.name || "Previous player";
        pushHistory(draft, {
          type: "takeover",
          userId: me.id,
          actorId: me.id,
          text: `${me.name} took over from ${prevName}`
        });
      } else {
        const durLabel = durationMin ? ` for ${formatShortDuration(durationMin * 60000)}` : "";
        pushHistory(draft, {
          type: "login",
          userId: me.id,
          actorId: me.id,
          text: `${me.name} logged in (${tag || "Playing"})${durLabel}`
        });
      }
      return { ok: true, displaced };
    });

    if (res.__abort) {
      toast(res.reason || "Account already taken", "warn");
      return false;
    }

    turnBannerUserId = null;
    closeModal("checkin-modal");
    closeModal("takeover-modal");
    toast(`You're checked in as ${me.name}!`, "success");
    if (res.displaced) {
      const prevName = MEMBER_MAP[res.displaced.userId]?.name || "Previous player";
      sendDiscordWebhook(`⚠️ **${me.name}** took over the account from **${prevName}**.`);
    } else {
      const durText = durationMin ? ` (~${formatShortDuration(durationMin * 60000)})` : "";
      sendDiscordWebhook(`🟢 **${me.name}** logged in${durText} — *${tag || "Playing"}*${note ? ` ("${note}")` : ""}`);
    }
    return true;
  }

  async function checkOut(forcedByOther = false) {
    const me = MEMBER_MAP[meId];
    if (!me) return;

    const res = await mutateState((draft) => {
      if (!draft.currentSession) {
        return { __abort: true, reason: "Account is already free." };
      }
      const t = now();
      const endedUser = MEMBER_MAP[draft.currentSession.userId];
      const durationMs = Math.max(0, t - draft.currentSession.startedAt);
      recordStats(draft, draft.currentSession.userId, durationMs, t);
      draft.currentSession = null;
      draft.nudge = null;
      const nextInQueue = draft.queue[0] ? MEMBER_MAP[draft.queue[0].userId] : null;

      pushHistory(draft, {
        type: "logout",
        userId: endedUser ? endedUser.id : me.id,
        actorId: me.id,
        durationMs,
        text: forcedByOther && endedUser && endedUser.id !== me.id
          ? `${me.name} marked account free (ended ${endedUser.name}'s ${formatShortDuration(durationMs)} session)`
          : `${endedUser ? endedUser.name : me.name} logged out (${formatShortDuration(durationMs)})`
      });
      return { ok: true, endedUser, nextInQueue, durationMs };
    });

    if (res.__abort) {
      toast(res.reason, "info");
      return;
    }

    closeModal("takeover-modal");
    toast("Account is now FREE!", "success");
    const nextMsg = res.nextInQueue ? ` Next up: **${res.nextInQueue.name}**!` : "";
    sendDiscordWebhook(`✅ **${res.endedUser ? res.endedUser.name : me.name}** logged out (${formatShortDuration(res.durationMs)}). Account is FREE!${nextMsg}`);
  }

  async function extendSession(addMinutes = 30) {
    const me = MEMBER_MAP[meId];
    if (!me) return;
    await mutateState((draft) => {
      if (!draft.currentSession || draft.currentSession.userId !== me.id) return { __abort: true };
      const elapsedMin = Math.ceil((now() - draft.currentSession.startedAt) / 60000);
      const base = Math.max(draft.currentSession.durationMin || elapsedMin, elapsedMin);
      draft.currentSession.durationMin = base + addMinutes;
      return { ok: true };
    });
    toast(`Added +${addMinutes}m to your timer`, "success");
  }

  async function toggleQueue() {
    const me = MEMBER_MAP[meId];
    if (!me) return;
    const res = await mutateState((draft) => {
      const idx = draft.queue.findIndex((q) => q.userId === me.id);
      if (idx >= 0) {
        draft.queue.splice(idx, 1);
        pushHistory(draft, { type: "queue", userId: me.id, actorId: me.id, text: `${me.name} left the queue` });
        return { ok: true, action: "left" };
      }
      draft.queue.push({ userId: me.id, joinedAt: now() });
      pushHistory(draft, { type: "queue", userId: me.id, actorId: me.id, text: `${me.name} joined the queue (#${draft.queue.length})` });
      return { ok: true, action: "joined" };
    });
    if (res.action === "joined") {
      toast("You're in the queue!", "success");
      sendDiscordWebhook(`⏳ **${me.name}** hopped in the queue ("I'm next!").`);
    } else if (res.action === "left") {
      toast("Left the queue", "info");
    }
  }

  async function sendNudge() {
    const me = MEMBER_MAP[meId];
    if (!me || !state.currentSession) return;
    const target = MEMBER_MAP[state.currentSession.userId];
    if (!target || target.id === me.id) return;

    const lastNudge = state.nudge;
    if (lastNudge && now() - lastNudge.ts < 30000) {
      toast("Easy! Wait a few seconds before nudging again.", "warn");
      return;
    }

    await mutateState((draft) => {
      if (!draft.currentSession) return { __abort: true };
      draft.nudge = {
        id: uid(),
        fromId: me.id,
        toId: draft.currentSession.userId,
        ts: now()
      };
      pushHistory(draft, {
        type: "nudge",
        userId: draft.currentSession.userId,
        actorId: me.id,
        text: `${me.name} nudged ${target.name}`
      });
      return { ok: true };
    });
    toast(`Nudged ${target.name}!`, "success");
    sendDiscordWebhook(`👋 **${me.name}** nudged **${target.name}** — "still playing?"`);
  }

  async function clearHistory() {
    if (!confirm("Clear the activity log for everyone?")) return;
    await mutateState((draft) => {
      draft.history = [];
      return { ok: true };
    });
    toast("Activity log cleared", "info");
  }

  function maybeAutoRelease() {
    if (!CFG.autoReleaseOnExpire) return;
    const s = state.currentSession;
    if (!s || !s.durationMin) return;
    const expiresAt = s.startedAt + s.durationMin * 60000;
    if (now() >= expiresAt) {
      mutateState((draft) => {
        if (!draft.currentSession || draft.currentSession.startedAt !== s.startedAt) return { __abort: true };
        const user = MEMBER_MAP[draft.currentSession.userId];
        const dur = draft.currentSession.durationMin * 60000;
        recordStats(draft, draft.currentSession.userId, dur, now());
        draft.currentSession = null;
        pushHistory(draft, {
          type: "logout",
          userId: user ? user.id : "",
          text: `${user ? user.name : "Player"}'s timer ended (auto-released)`
        });
        return { ok: true };
      });
    }
  }

  // ---------- Incoming State Effects ----------
  function isNameTakenByOther(memberId) {
    const claim = state.claimedNames && state.claimedNames[memberId];
    return Boolean(claim && claim.deviceId && claim.deviceId !== deviceId);
  }

  async function claimIdentity(pickedId) {
    const picked = MEMBER_MAP[pickedId];
    if (!picked) return false;

    const res = await mutateState((draft) => {
      const existing = draft.claimedNames[picked.id];
      if (existing && existing.deviceId && existing.deviceId !== deviceId) {
        return { __abort: true, reason: `${picked.name} is already taken by another device!` };
      }
      draft.claimedNames[picked.id] = {
        deviceId,
        claimedAt: now()
      };
      if (!existing) {
        pushHistory(draft, {
          type: "queue",
          userId: picked.id,
          actorId: picked.id,
          text: `${picked.name} claimed their name`
        });
      }
      return { ok: true };
    });

    if (res.__abort) {
      toast(res.reason || "That name is already taken!", "warn");
      pendingIdentityId = "";
      $("identity-confirm").classList.add("hidden");
      $("identity-grid").classList.remove("hidden");
      $("identity-desc").classList.remove("hidden");
      renderIdentityGrid();
      return false;
    }

    meId = picked.id;
    isIdentityLocked = true;
    localStorage.setItem(LS_ME, meId);
    localStorage.setItem(LS_ME_LOCKED, "1");
    return true;
  }

  function ensureLegacyClaimSynced() {
    if (hasSyncedLegacyClaim || !isIdentityLocked || !meId || !MEMBER_MAP[meId]) return;
    hasSyncedLegacyClaim = true;
    const existing = state.claimedNames && state.claimedNames[meId];
    if (!existing) {
      mutateState((draft) => {
        if (draft.claimedNames[meId]) return { __abort: true };
        draft.claimedNames[meId] = { deviceId, claimedAt: now() };
        return { ok: true };
      });
    }
  }

  function applyIncomingState(next, fromRemote = true) {
    const prevSession = state.currentSession;
    const nextSession = next.currentSession;
    state = normalizeState(next);

    // Register pre-existing local selection in Firebase once so it locks for everyone
    ensureLegacyClaimSynced();

    // If identity modal is currently open, refresh taken badges live
    if (!$("identity-modal").classList.contains("hidden")) {
      if (pendingIdentityId && isNameTakenByOther(pendingIdentityId)) {
        const takenName = MEMBER_MAP[pendingIdentityId]?.name || "That name";
        toast(`${takenName} was just claimed by someone else!`, "warn");
        pendingIdentityId = "";
        $("identity-confirm").classList.add("hidden");
        $("identity-grid").classList.remove("hidden");
        $("identity-desc").classList.remove("hidden");
      }
      renderIdentityGrid();
    }

    // Notify when account becomes FREE and you're #1 in queue
    if (fromRemote && prevSession && !nextSession) {
      if (state.queue[0] && state.queue[0].userId === meId) {
        turnBannerUserId = meId;
        sendBrowserNotification("It's your turn! 🎮", "The shared account is free now.");
      } else {
        sendBrowserNotification("Account is FREE", "Nobody is logged in right now.");
      }
    }

    // Notify when a friend checks in
    if (fromRemote && nextSession) {
      const key = `${nextSession.userId}_${nextSession.startedAt}`;
      if (key !== lastNotifiedSessionKey && nextSession.userId !== meId) {
        lastNotifiedSessionKey = key;
        const p = MEMBER_MAP[nextSession.userId];
        if (p) {
          sendBrowserNotification(`${p.name} logged in`, `${nextSession.tag || "Playing"} on ${CFG.accountLabel}`);
        }
      }
    }

    // Notify on new nudge directed at you
    if (state.nudge && state.nudge.id !== lastNotifiedNudgeId) {
      lastNotifiedNudgeId = state.nudge.id;
      if (fromRemote && state.nudge.toId === meId) {
        const from = MEMBER_MAP[state.nudge.fromId];
        if (from) {
          sendBrowserNotification(`👋 ${from.name} nudged you`, "Are you still playing on the shared account?");
        }
      }
    }

    if (nextSession && turnBannerUserId === nextSession.userId) {
      turnBannerUserId = null;
    }

    render();
  }

  // ---------- Rendering ----------
  function render() {
    renderHeader();
    renderBanners();
    renderHero();
    renderSquad();
    renderQueue();
    renderHistory();
    renderStats();
    updateTimerTick();
  }

  function renderHeader() {
    $("app-title").textContent = CFG.appTitle || "SquadSlot";
    $("account-label").textContent = CFG.accountLabel || "Shared Account";

    const me = MEMBER_MAP[meId];
    const meBtn = $("me-btn");
    const meIcon = $("me-icon");
    if (me) {
      $("me-avatar").textContent = me.emoji || me.name[0];
      $("me-avatar").style.background = me.color;
      $("me-name").textContent = me.name;
      meBtn.classList.add("is-locked");
      meBtn.title = `Locked to ${me.name} on this device`;
      meIcon.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    } else {
      $("me-avatar").textContent = "?";
      $("me-avatar").style.background = "#475569";
      $("me-name").textContent = "Pick Name";
      meBtn.classList.remove("is-locked");
      meBtn.title = "Pick your name (one-time choice)";
      meIcon.innerHTML = "";
    }

    const syncPill = $("sync-badge");
    syncPill.classList.remove("is-live", "is-offline");
    if (mode === "firebase") {
      if (fbConnected) {
        syncPill.classList.add("is-live");
        $("sync-text").textContent = "Live Sync";
      } else {
        syncPill.classList.add("is-offline");
        $("sync-text").textContent = "Reconnecting…";
      }
      $("demo-banner").classList.add("hidden");
    } else {
      $("sync-text").textContent = "Local Demo";
      $("demo-banner").classList.remove("hidden");
    }

    $("notify-btn").classList.toggle("is-active", notificationsEnabled());
  }

  function renderBanners() {
    // Nudge banner
    const dismissed = localStorage.getItem(LS_DISMISSED_NUDGE);
    const nudge = state.nudge;
    if (nudge && nudge.id !== dismissed && state.currentSession && now() - nudge.ts < 120000) {
      const from = MEMBER_MAP[nudge.fromId];
      const to = MEMBER_MAP[nudge.toId];
      const text = nudge.toId === meId
        ? `👋 ${from.name} nudged you: "Still playing or done?"`
        : `👋 ${from.name} nudged ${to.name} (${formatRelative(nudge.ts)})`;
      $("nudge-text").textContent = text;
      $("nudge-banner").classList.remove("hidden");
    } else {
      $("nudge-banner").classList.add("hidden");
    }

    // Turn banner
    if (!state.currentSession && turnBannerUserId && turnBannerUserId === meId) {
      $("turn-text").textContent = "🎉 The account just freed up and you're #1 in line!";
      $("turn-banner").classList.remove("hidden");
    } else {
      $("turn-banner").classList.add("hidden");
    }
  }

  function renderHero() {
    const card = $("hero-card");
    const s = state.currentSession;
    const me = MEMBER_MAP[meId];
    const inQueue = Boolean(me && state.queue.some((q) => q.userId === me.id));

    card.classList.remove("is-free", "is-occupied", "is-mine", "is-expired");

    if (!s) {
      card.classList.add("is-free");
      $("hero-status-label").textContent = "ACCOUNT FREE";
      $("hero-tag").classList.add("hidden");
      $("hero-avatar").innerHTML = "<span>✓</span>";
      $("hero-avatar").style.background = "";
      $("hero-avatar").style.borderColor = "";
      $("hero-avatar").style.color = "";
      $("hero-headline").textContent = "Nobody is logged in";

      const lastLogout = state.history.find((h) => h.type === "logout");
      if (lastLogout && MEMBER_MAP[lastLogout.userId]) {
        $("hero-subtext").textContent = `Last played by ${MEMBER_MAP[lastLogout.userId].name} · ${formatRelative(lastLogout.ts)}`;
      } else {
        $("hero-subtext").textContent = "The account is ready — tap below to hop in.";
      }

      $("hero-note").classList.add("hidden");
      $("timer-panel").classList.add("hidden");

      const firstQueued = state.queue[0] ? MEMBER_MAP[state.queue[0].userId] : null;
      const hint = firstQueued && firstQueued.id !== meId
        ? `<button class="btn btn-emerald" id="action-checkin" type="button">I'm Playing Now</button>
           <span class="card-meta">(${escapeHtml(firstQueued.name)} is #1 in queue)</span>`
        : `<button class="btn btn-emerald" id="action-checkin" type="button">I'm Playing Now</button>`;
      $("hero-actions").innerHTML = hint;
      $("action-checkin").addEventListener("click", () => ensureIdentity(openCheckinModal));
      return;
    }

    const player = MEMBER_MAP[s.userId];
    const isMine = meId === s.userId;
    const isExpired = Boolean(s.durationMin && now() >= s.startedAt + s.durationMin * 60000);

    card.classList.add(isExpired ? "is-expired" : isMine ? "is-mine" : "is-occupied");
    $("hero-status-label").textContent = isExpired
      ? "TIMER EXPIRED"
      : isMine
      ? "YOU ARE LOGGED IN"
      : "CURRENTLY IN USE";

    if (s.tag) {
      $("hero-tag").textContent = s.tag;
      $("hero-tag").classList.remove("hidden");
    } else {
      $("hero-tag").classList.add("hidden");
    }

    $("hero-avatar").innerHTML = `<span>${escapeHtml(player.emoji || player.name[0])}</span>`;
    $("hero-avatar").style.background = player.color;
    $("hero-avatar").style.borderColor = "rgba(255,255,255,0.28)";
    $("hero-avatar").style.color = "#fff";

    $("hero-headline").textContent = isMine
      ? `You (${player.name}) are playing`
      : `${player.name} is logged in`;

    $("hero-subtext").textContent = isExpired
      ? `Planned session ended — ${player.name} might have forgotten to log out.`
      : `Checked in at ${formatClock(s.startedAt)}${s.durationMin ? ` · planned ${formatShortDuration(s.durationMin * 60000)}` : " · no time limit"}`;

    if (s.note) {
      $("hero-note").textContent = `“${s.note}”`;
      $("hero-note").classList.remove("hidden");
    } else {
      $("hero-note").classList.add("hidden");
    }

    $("timer-panel").classList.remove("hidden");
    $("started-at").textContent = formatClock(s.startedAt);
    $("remaining-metric").classList.toggle("hidden", !s.durationMin);
    $("progress-track").classList.toggle("hidden", !s.durationMin);

    if (isMine) {
      $("hero-actions").innerHTML = `
        <button class="btn btn-emerald" id="action-logout" type="button">I'm Done (Free Account)</button>
        <button class="btn btn-secondary" id="action-extend" type="button">+30m</button>
      `;
      $("action-logout").addEventListener("click", () => checkOut(false));
      $("action-extend").addEventListener("click", () => extendSession(30));
    } else {
      $("hero-actions").innerHTML = `
        <button class="btn ${inQueue ? "btn-secondary" : "btn-primary"}" id="action-queue" type="button">
          ${inQueue ? "Leave Queue" : "I'm Next (Join Queue)"}
        </button>
        <button class="btn btn-secondary" id="action-nudge" type="button">👋 Nudge ${escapeHtml(player.name)}</button>
        <button class="btn btn-ghost" id="action-takeover" type="button">Take Over</button>
      `;
      $("action-queue").addEventListener("click", () => ensureIdentity(toggleQueue));
      $("action-nudge").addEventListener("click", () => ensureIdentity(sendNudge));
      $("action-takeover").addEventListener("click", () => ensureIdentity(openTakeoverModal));
    }
  }

  function updateTimerTick() {
    tickCount += 1;
    const s = state.currentSession;
    if (s) {
      const elapsed = Math.max(0, now() - s.startedAt);
      $("elapsed-time").textContent = formatDurationHMS(elapsed);

      if (s.durationMin) {
        const totalMs = s.durationMin * 60000;
        const remaining = totalMs - elapsed;
        $("remaining-time").textContent = remaining >= 0 ? formatDurationHMS(remaining) : `-${formatShortDuration(-remaining)}`;
        const pct = Math.min(100, Math.max(0, (elapsed / totalMs) * 100));
        $("progress-fill").style.width = `${pct}%`;

        if (remaining < 0 && !$("hero-card").classList.contains("is-expired")) {
          renderHero();
        }
      }

      maybeAutoRelease();
    }

    // Refresh relative timestamps ("2m ago") every 30s without full DOM churn
    if (tickCount % 30 === 0) {
      renderSquad();
      renderQueue();
      renderHistory();
      renderStats();
    }
  }

  function renderSquad() {
    const s = state.currentSession;
    const queueMap = new Map(state.queue.map((q, idx) => [q.userId, idx + 1]));
    $("squad-count").textContent = `${MEMBERS.length} friends`;

    $("squad-list").innerHTML = MEMBERS.map((m) => {
      const isPlaying = s && s.userId === m.id;
      const qPos = queueMap.get(m.id);
      const isMe = m.id === meId;
      const st = state.stats[m.id];

      let meta = "Hasn't logged in yet";
      if (isPlaying) {
        meta = `${escapeHtml(s.tag || "Playing")} since ${formatClock(s.startedAt)}`;
      } else if (st && st.lastPlayedAt) {
        meta = `Last played ${formatRelative(st.lastPlayedAt)}`;
      }

      let badgeHtml = `<span class="member-badge badge-idle">Offline</span>`;
      if (isPlaying) {
        badgeHtml = `<span class="member-badge badge-playing">● In Game</span>`;
      } else if (qPos) {
        badgeHtml = `<span class="member-badge badge-queue">Queue #${qPos}</span>`;
      }

      return `
        <div class="squad-row ${isPlaying ? "is-playing" : ""} ${isMe ? "is-me" : ""}">
          <div class="member-avatar" style="background:${m.color}">${escapeHtml(m.emoji || m.name[0])}</div>
          <div class="member-info">
            <div class="member-name-row">
              <span class="member-name">${escapeHtml(m.name)}</span>
              ${isMe ? `<span class="you-tag">You</span>` : ""}
            </div>
            <div class="member-meta">${meta}</div>
          </div>
          ${badgeHtml}
        </div>
      `;
    }).join("");
  }

  function renderQueue() {
    const q = state.queue;
    $("queue-count").textContent = `${q.length} waiting`;

    if (q.length === 0) {
      $("queue-list").innerHTML = `<div class="empty-state">Nobody waiting in line yet.</div>`;
    } else {
      $("queue-list").innerHTML = q.map((item, idx) => {
        const m = MEMBER_MAP[item.userId];
        return `
          <div class="queue-item">
            <span class="queue-pos">${idx + 1}</span>
            <div class="member-avatar" style="width:30px;height:30px;border-radius:9px;font-size:0.85rem;background:${m.color}">
              ${escapeHtml(m.emoji || m.name[0])}
            </div>
            <div class="member-info">
              <div class="member-name">${escapeHtml(m.name)}</div>
              <div class="member-meta">Waiting ${formatRelative(item.joinedAt)}</div>
            </div>
          </div>
        `;
      }).join("");
    }

    const me = MEMBER_MAP[meId];
    const isPlaying = Boolean(state.currentSession && state.currentSession.userId === meId);
    const inQueue = Boolean(me && q.some((item) => item.userId === me.id));

    if (state.currentSession && !isPlaying) {
      $("queue-footer").innerHTML = `
        <button class="btn btn-sm btn-block ${inQueue ? "btn-ghost" : "btn-secondary"}" id="queue-toggle-btn" type="button">
          ${inQueue ? "Remove Me from Queue" : "+ Join Queue (I'm Next)"}
        </button>`;
      $("queue-toggle-btn").addEventListener("click", () => ensureIdentity(toggleQueue));
    } else {
      $("queue-footer").innerHTML = "";
    }
  }

  function renderHistory() {
    const list = state.history;
    if (!list.length) {
      $("history-list").innerHTML = `<div class="empty-state">No activity yet. First check-in shows up here!</div>`;
      return;
    }

    $("history-list").innerHTML = list.map((item) => `
      <div class="history-item">
        <span class="history-dot ${escapeHtml(item.type || "info")}"></span>
        <div class="history-content">
          <div class="history-text">${escapeHtml(item.text)}</div>
          <div class="history-time">${formatClock(item.ts)} · ${formatRelative(item.ts)}</div>
        </div>
      </div>
    `).join("");
  }

  function renderStats() {
    const rows = MEMBERS.map((m) => {
      const s = state.stats[m.id] || { totalMs: 0, sessions: 0 };
      const liveExtra = state.currentSession && state.currentSession.userId === m.id
        ? Math.max(0, now() - state.currentSession.startedAt)
        : 0;
      return {
        member: m,
        totalMs: s.totalMs + liveExtra,
        sessions: s.sessions + (liveExtra > 0 ? 1 : 0)
      };
    }).sort((a, b) => b.totalMs - a.totalMs);

    const maxMs = Math.max(1, ...rows.map((r) => r.totalMs));

    $("stats-list").innerHTML = rows.map((r) => {
      const pct = r.totalMs > 0 ? Math.max(4, Math.round((r.totalMs / maxMs) * 100)) : 0;
      return `
        <div class="stat-row">
          <div class="stat-top">
            <span class="stat-name">
              <span>${escapeHtml(r.member.emoji || "")}</span>
              <span>${escapeHtml(r.member.name)}</span>
            </span>
            <span class="stat-val mono">${formatShortDuration(r.totalMs)} · ${r.sessions} ${r.sessions === 1 ? "session" : "sessions"}</span>
          </div>
          <div class="stat-bar-track">
            <div class="stat-bar-fill" style="width:${pct}%;background:${r.member.color}"></div>
          </div>
        </div>
      `;
    }).join("");
  }

  // ---------- Modals ----------
  function openModal(id) { $(id).classList.remove("hidden"); }
  function closeModal(id) { $(id).classList.add("hidden"); }

  function renderIdentityGrid() {
    let availableCount = 0;
    const cardsHtml = MEMBERS.map((m) => {
      const taken = isNameTakenByOther(m.id);
      if (!taken) availableCount += 1;
      return `
        <button class="identity-card ${taken ? "is-taken" : ""}" data-member="${m.id}" type="button" ${taken ? "disabled" : ""}>
          <span class="member-avatar" style="width:34px;height:34px;border-radius:10px;background:${m.color}">${escapeHtml(m.emoji || m.name[0])}</span>
          <span class="identity-card-name">${escapeHtml(m.name)}</span>
          ${taken ? `<span class="taken-badge">🔒 Taken</span>` : ""}
        </button>
      `;
    }).join("");

    const emptyNotice = availableCount === 0
      ? `<div class="identity-all-taken">All ${MEMBERS.length} names have been claimed. If you switched phones or cleared browser data, ask the admin to release your name in Firebase.</div>`
      : "";

    $("identity-grid").innerHTML = cardsHtml + emptyNotice;

    $("identity-grid").querySelectorAll("[data-member]:not(:disabled)").forEach((btn) => {
      btn.addEventListener("click", () => {
        const picked = MEMBER_MAP[btn.dataset.member];
        if (!picked || isNameTakenByOther(picked.id)) return;
        pendingIdentityId = picked.id;
        $("identity-confirm-card").innerHTML = `
          <span class="member-avatar" style="width:40px;height:40px;border-radius:12px;background:${picked.color}">${escapeHtml(picked.emoji || picked.name[0])}</span>
          <span>${escapeHtml(picked.name)}</span>
        `;
        $("identity-confirm-btn").textContent = `Yes, I'm ${picked.name}`;
        $("identity-grid").classList.add("hidden");
        $("identity-desc").classList.add("hidden");
        $("identity-confirm").classList.remove("hidden");
      });
    });
  }

  function openIdentityModal(onPicked) {
    if (isIdentityLocked && meId && MEMBER_MAP[meId]) {
      toast(`Name is locked to ${MEMBER_MAP[meId].name} on this device.`, "info");
      return;
    }

    pendingIdentityId = "";
    pendingIdentityCallback = typeof onPicked === "function" ? onPicked : null;
    $("identity-grid").classList.remove("hidden");
    $("identity-desc").classList.remove("hidden");
    $("identity-confirm").classList.add("hidden");
    renderIdentityGrid();
    openModal("identity-modal");
  }

  function openCheckinModal() {
    $("checkin-note").value = "";
    renderCheckinChips();
    openModal("checkin-modal");
  }

  function renderCheckinChips() {
    const durations = CFG.durationOptions || [];
    $("duration-chips").innerHTML = durations.map((d) => `
      <button class="choice-chip ${selectedDuration === d.value ? "active" : ""}" type="button" data-dur="${d.value === null ? "null" : d.value}">
        ${escapeHtml(d.label)}
      </button>
    `).join("");

    $("duration-chips").querySelectorAll("[data-dur]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedDuration = btn.dataset.dur === "null" ? null : Number(btn.dataset.dur);
        renderCheckinChips();
      });
    });

    const tags = CFG.statusTags || ["Playing"];
    $("tag-chips").innerHTML = tags.map((t) => `
      <button class="choice-chip ${selectedTag === t ? "active" : ""}" type="button" data-tag="${escapeHtml(t)}">
        ${escapeHtml(t)}
      </button>
    `).join("");

    $("tag-chips").querySelectorAll("[data-tag]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedTag = btn.dataset.tag;
        renderCheckinChips();
      });
    });
  }

  function openTakeoverModal() {
    const s = state.currentSession;
    if (!s) return;
    const holder = MEMBER_MAP[s.userId];
    $("takeover-desc").textContent =
      `Did ${holder.name} forget to log out? You can mark the account free or take over right now.`;
    openModal("takeover-modal");
  }

  function openSetupModal() {
    const box = $("setup-status-box");
    if (mode === "firebase") {
      box.innerHTML = fbConnected
        ? `🟢 <strong>Live Sync Active</strong> — connected to Firebase Realtime Database. All 5 friends see changes instantly.`
        : `🟡 <strong>Connecting to Firebase…</strong> — double-check your <code>databaseURL</code> and internet connection.`;
    } else {
      box.innerHTML = `🟠 <strong>Local Demo Mode</strong> — updates save in this browser and sync between tabs on this device only.`;
    }
    openModal("setup-modal");
  }

  // ---------- Firebase Dynamic Loader ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  async function initFirebase() {
    try {
      await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
      await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-database-compat.js");

      if (!window.firebase.apps.length) {
        window.firebase.initializeApp(CFG.firebase);
      }
      const db = window.firebase.database();
      mode = "firebase";

      db.ref(".info/serverTimeOffset").on("value", (snap) => {
        serverOffsetMs = snap.val() || 0;
      });

      db.ref(".info/connected").on("value", (snap) => {
        fbConnected = Boolean(snap.val());
        renderHeader();
      });

      dbRef = db.ref(CFG.dbPath || "squadslot/main");
      let initialLoad = true;
      dbRef.on("value", (snap) => {
        const val = snap.val();
        applyIncomingState(val || DEFAULT_STATE, !initialLoad);
        initialLoad = false;
      }, (err) => {
        toast(`Sync error: ${err.message}`, "error");
      });
    } catch {
      toast("Could not load Firebase — falling back to Local Demo Mode.", "warn");
      initLocalMode();
    }
  }

  function initLocalMode() {
    mode = "local";
    if ("BroadcastChannel" in window) {
      channel = new BroadcastChannel("squadslot_sync");
      channel.onmessage = (ev) => applyIncomingState(ev.data, true);
    }
    window.addEventListener("storage", (ev) => {
      if (ev.key === LS_STATE && ev.newValue) {
        try {
          applyIncomingState(JSON.parse(ev.newValue), true);
        } catch {
          // ignore
        }
      }
    });
    applyIncomingState(loadLocalState(), false);
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    $("me-btn").addEventListener("click", () => {
      if (isIdentityLocked && meId && MEMBER_MAP[meId]) {
        toast(`Name is locked to ${MEMBER_MAP[meId].name} on this device.`, "info");
        return;
      }
      openIdentityModal();
    });

    $("identity-back-btn").addEventListener("click", () => {
      pendingIdentityId = "";
      $("identity-confirm").classList.add("hidden");
      $("identity-grid").classList.remove("hidden");
      $("identity-desc").classList.remove("hidden");
    });

    $("identity-confirm-btn").addEventListener("click", async () => {
      if (!pendingIdentityId || !MEMBER_MAP[pendingIdentityId] || isIdentityLocked) return;
      const btn = $("identity-confirm-btn");
      btn.disabled = true;
      const ok = await claimIdentity(pendingIdentityId);
      btn.disabled = false;
      if (!ok) return;
      const cb = pendingIdentityCallback;
      pendingIdentityId = "";
      pendingIdentityCallback = null;
      closeModal("identity-modal");
      render();
      toast(`Locked in as ${MEMBER_MAP[meId].name}!`, "success");
      if (typeof cb === "function") cb();
    });
    $("sync-badge").addEventListener("click", openSetupModal);
    $("demo-setup-btn").addEventListener("click", openSetupModal);
    $("footer-setup-btn").addEventListener("click", openSetupModal);

    $("notify-btn").addEventListener("click", async () => {
      if (!("Notification" in window)) {
        toast("Notifications aren't supported in this browser.", "warn");
        return;
      }
      if (notificationsEnabled()) {
        localStorage.setItem(LS_NOTIFY, "0");
        renderHeader();
        toast("Browser notifications muted", "info");
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm === "granted") {
        localStorage.setItem(LS_NOTIFY, "1");
        toast("Notifications enabled!", "success");
      } else {
        toast("Permission blocked — enable in browser settings.", "warn");
      }
      renderHeader();
    });

    $("nudge-dismiss").addEventListener("click", () => {
      if (state.nudge) localStorage.setItem(LS_DISMISSED_NUDGE, state.nudge.id);
      $("nudge-banner").classList.add("hidden");
    });

    $("turn-claim-btn").addEventListener("click", () => {
      turnBannerUserId = null;
      openCheckinModal();
    });
    $("turn-dismiss-btn").addEventListener("click", () => {
      turnBannerUserId = null;
      $("turn-banner").classList.add("hidden");
    });

    $("confirm-checkin-btn").addEventListener("click", () => {
      checkIn({
        durationMin: selectedDuration,
        tag: selectedTag,
        note: $("checkin-note").value
      });
    });

    $("confirm-free-btn").addEventListener("click", () => checkOut(true));
    $("confirm-takeover-btn").addEventListener("click", () => {
      checkIn({
        durationMin: selectedDuration,
        tag: selectedTag,
        note: "",
        allowTakeover: true
      });
    });

    $("clear-history-btn").addEventListener("click", clearHistory);

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        const tab = btn.dataset.tab;
        $("tab-history").classList.toggle("hidden", tab !== "history");
        $("tab-stats").classList.toggle("hidden", tab !== "stats");
        $("clear-history-btn").classList.toggle("hidden", tab !== "history");
      });
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop && backdrop.id !== "pin-modal" && backdrop.id !== "identity-modal") {
          backdrop.classList.add("hidden");
        }
      });
    });

    // PIN Gate
    $("pin-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const entered = $("pin-input").value.trim();
      if (entered === String(CFG.roomPin).trim()) {
        localStorage.setItem(LS_PIN, entered);
        $("pin-error").classList.add("hidden");
        closeModal("pin-modal");
        if (!meId) openIdentityModal();
      } else {
        $("pin-error").classList.remove("hidden");
        $("pin-input").select();
      }
    });
  }

  function init() {
    bindEvents();

    const pin = String(CFG.roomPin || "").trim();
    const pinLocked = pin && localStorage.getItem(LS_PIN) !== pin;

    const hasFirebase = Boolean(CFG.firebase && CFG.firebase.databaseURL && CFG.firebase.databaseURL.trim());
    if (hasFirebase) {
      initFirebase();
    } else {
      initLocalMode();
    }

    if (pinLocked) {
      openModal("pin-modal");
      setTimeout(() => $("pin-input").focus(), 120);
    } else if (!meId) {
      openIdentityModal();
    }

    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(updateTimerTick, 1000);
  }

  init();
})();
