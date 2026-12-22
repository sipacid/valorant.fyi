// index.js — the challenge screen: mode picker, run lifecycle, shared-link handling.

(function (VF) {
  "use strict";

  const screenEl = VF.qs("#challenge-screen");
  const pickerEl = VF.qs("#mode-picker");
  const runRootEl = VF.qs("#run-root");
  const bannerEl = VF.qs("#challenge-banner");
  const flashEl = VF.qs("#challenge-flash");

  let prefs = VF.runState.loadPrefs();
  let lockedAgent = null;
  let teardowns = [];
  let booting = true;
  let flashTimer = null;
  let focusAfterRender = null;

  const modeOrder = ["bingo", "gauntlet", "ruleset", "draw"];
  const modeOf = (name) => VF.modes[name];

  // ------------------------------------------------------------------
  // Pool assembly
  // ------------------------------------------------------------------

  /**
   * A run is either *shareable* (official catalog only, so everyone on the link
   * builds the identical card) or *local* (your disabled list and your custom
   * challenges apply, but the card can't be shared). You can't have both.
   */
  function poolFor({ seedObj, local, agentMode, diffMask, opts, agent }) {
    if (!local) return VF.pool.resolve({ seed: seedObj }).pool;
    const { pool } = VF.pool.resolve({ seed: null, agentMode, diffMask, opts });
    return agentMode === 1 ? VF.pool.forAgent(pool, agent) : pool;
  }

  function availability(modeName) {
    const mode = modeOf(modeName);
    const seedStr = VF.seed.newSeed({
      mode: modeName,
      agentMode: prefs.agentMode,
      diffMask: prefs.diffMask,
      tier: prefs.tier,
      opts: prefs.opts,
    });
    const seedObj = VF.seed.decodeSeed(seedStr);
    const pool = poolFor({
      seedObj,
      local: prefs.local,
      agentMode: prefs.agentMode,
      diffMask: prefs.diffMask,
      opts: prefs.opts,
      agent: lockedAgent,
    });
    const usable =
      mode.kind === "any" ? pool : pool.filter((e) => e.kind === mode.kind);
    const have =
      typeof mode.availableCount === "function" ? mode.availableCount(usable) : usable.length;
    return { have, need: mode.needs(seedObj) };
  }

  // ------------------------------------------------------------------
  // Run lifecycle
  // ------------------------------------------------------------------

  function buildRun(modeName) {
    const mode = modeOf(modeName);
    const seedStr = VF.seed.newSeed({
      mode: modeName,
      agentMode: prefs.agentMode,
      diffMask: prefs.diffMask,
      tier: prefs.tier,
      opts: prefs.opts,
    });
    const seedObj = VF.seed.decodeSeed(seedStr);
    const pool = poolFor({
      seedObj,
      local: prefs.local,
      agentMode: prefs.agentMode,
      diffMask: prefs.diffMask,
      opts: prefs.opts,
      agent: lockedAgent,
    });
    const state = mode.build({
      seedStr,
      seed: { ...seedObj, shared: false },
      pool,
      agent: prefs.agentMode === 1 ? lockedAgent : null,
    });
    if (!state) return null;
    state.local = Boolean(prefs.local);
    return VF.runState.saveRun(state);
  }

  /** Rebuilds a saved run's card from its seed — nothing about the card is stored. */
  function rehydrate(state) {
    const seedObj = VF.seed.decodeSeed(state.seed);
    if (!seedObj) return null;
    const compat = VF.seed.compatibility(seedObj);
    if (!compat.ok) return null;
    return seedObj;
  }

  function startRun(modeName) {
    const state = buildRun(modeName);
    if (!state) {
      const info = availability(modeName);
      const msg = `Only ${info.have} challenge${info.have === 1 ? "" : "s"} available — ${modeOf(modeName).label} needs ${info.need}.`;
      VF.toast(msg, "warn");
      if (VF.router.current() === "modes") {
        renderPicker();
      } else {
        VF.router.setSeedParam(null);
        VF.router.go("modes");
      }
      return;
    }
    hideBanner();
    VF.router.setSeedParam(state.local ? null : state.seed);
    VF.router.go("run");
    window.scrollTo(0, 0);
  }

  /** "I'm finished" — used by the run footer's Exit and by draw mode's Done. */
  function exitRun() {
    VF.runState.clearRun();
    VF.router.setSeedParam(null);
    VF.router.go("landing");
    window.scrollTo(0, 0);
  }

  function teardown() {
    for (const fn of teardowns) fn();
    teardowns = [];
    document.body.classList.remove("carousel-takeover");
    if (runRootEl) {
      runRootEl.innerHTML = "";
      delete runRootEl.dataset.mode;
    }
    // Leaving a spin or draw behind must not leave its timers, cards or
    // spin-active backdrop attached to the next screen.
    VF.spin.backToLanding();
  }

  // ------------------------------------------------------------------
  // Shared run API handed to each mode
  // ------------------------------------------------------------------

  function makeApi(state) {
    return {
      save: (s) => VF.runState.saveRun(s),
      pool() {
        const seedObj = VF.seed.decodeSeed(state.seed);
        return poolFor({
          seedObj,
          local: state.local,
          agentMode: seedObj.agentMode,
          diffMask: seedObj.diffMask,
          opts: seedObj.opts,
          agent: state.agent,
        });
      },
      subtitle(s) {
        const bits = [];
        if (s.agent) bits.push(`Locked to ${s.agent}`);
        else {
          const seedObj = VF.seed.decodeSeed(s.seed);
          bits.push(seedObj && seedObj.agentMode === 1 ? "Your agent" : "Any agent");
        }
        bits.push(s.local ? "Your custom pool" : "Official pool");
        return VF.el("p", { class: "run-subtitle", textContent: bits.join(" · ") });
      },
      footer(s) {
        return VF.el("div", { class: "run-footer" }, [
          VF.el("button", {
            type: "button",
            class: "run-action",
            textContent: "New card",
            onClick: () => startRun(s.mode),
          }),
          VF.el("button", {
            type: "button",
            class: "run-action",
            textContent: "Change mode",
            onClick() {
              VF.runState.clearRun();
              VF.router.setSeedParam(null);
              VF.router.go("modes");
              window.scrollTo(0, 0);
            },
          }),
          VF.el("button", {
            type: "button",
            class: "run-action run-action--primary",
            textContent: s.local ? "Can't share" : "Copy share link",
            disabled: s.local,
            title: s.local
              ? "Cards using your custom pool can't be shared — others don't have your challenges."
              : "Everyone gets the same challenges. Everyone rolls their own agent.",
            onClick: (event) => shareCurrent(s, event.currentTarget),
          }),
          VF.el("button", {
            type: "button",
            class: "run-action",
            textContent: "Challenge pool",
            dataset: { overlayOpener: "manage-overlay" },
            onClick: VF.manage.open,
          }),
          VF.el("button", {
            type: "button",
            class: "run-action",
            textContent: "Exit",
            onClick: exitRun,
          }),
        ]);
      },
      shake() {
        const target = VF.router.current() === "landing" ? VF.qs("main") : runRootEl;
        if (!target) return;
        target.classList.add("shake");
        setTimeout(() => target.classList.remove("shake"), 320);
      },
      flash(text) {
        if (!flashEl) return;
        flashEl.textContent = text;
        flashEl.classList.remove("is-on");
        // Force a reflow so the animation restarts on a repeat win.
        void flashEl.offsetWidth;
        flashEl.classList.add("is-on");
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => flashEl.classList.remove("is-on"), 1200);
      },
      carousel(on) {
        document.body.classList.toggle("carousel-takeover", Boolean(on));
        if (!on) VF.spin.clearPostSpinButtons();
      },
      reroll: () => startRun(state.mode),
      share: (button) => shareCurrent(state, button),
      exit: exitRun,
      onTeardown: (fn) => teardowns.push(fn),
    };
  }

  /**
   * Feedback goes to a document-level toast rather than the in-screen banner:
   * the banner lives inside #challenge-screen, which is hidden while the
   * carousel is taken over — exactly when draw mode's Share button is pressed.
   *
   * @param {HTMLElement} [button] the button pressed, for an inline "Copied!"
   */
  async function shareCurrent(state, button) {
    if (state.local) {
      VF.toast("This card uses your own challenges, so it can't be shared.", "warn");
      return;
    }
    const result = await VF.share.copy(state.seed);
    if (result.ok) {
      VF.toast("Link copied — everyone gets the same challenges.", "ok");
      VF.confirmButton(button, "Copied!");
    } else {
      VF.toast("Couldn't copy automatically — copy the link manually.", "warn");
    }
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  function showBanner(text, tone) {
    if (!bannerEl) return;
    bannerEl.textContent = text;
    bannerEl.className = `challenge-banner challenge-banner--${tone || "info"}`;
    bannerEl.hidden = false;
  }

  const hideBanner = () => {
    if (bannerEl) bannerEl.hidden = true;
  };

  function renderPicker() {
    if (!pickerEl) return;
    // Re-read rather than trusting the module-level copy: the challenge-pool
    // overlay writes prefs too (it switches the custom pool on when you add your
    // first challenge), and a stale copy here made the toggle look untouched.
    // Every mutation persists immediately, so loading is always current.
    prefs = VF.runState.loadPrefs();
    const active = document.activeElement;
    const previousFocus =
      focusAfterRender ||
      (active && pickerEl.contains(active) ? active.dataset.focusKey : null);
    focusAfterRender = null;
    pickerEl.innerHTML = "";

    const modeCards = VF.el(
      "div",
      { class: "mode-cards", role: "radiogroup", "aria-label": "Challenge mode" },
      modeOrder.map((name) => {
        const mode = modeOf(name);
        const { have, need } = availability(name);
        const ok = have >= need;
        const selected = prefs.mode === name;
        const card = VF.el(
          "button",
          {
            type: "button",
            class: `mode-card${selected ? " is-selected" : ""}${ok ? "" : " is-short"}`,
            role: "radio",
            "aria-checked": String(selected),
            tabIndex: selected ? 0 : -1,
            dataset: { focusKey: `mode-${name}` },
            onClick() {
              prefs.mode = name;
              VF.runState.savePrefs(prefs);
              focusAfterRender = `mode-${name}`;
              renderPicker();
            },
            onKeydown(event) {
              const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
              if (!keys.includes(event.key)) return;
              event.preventDefault();
              let index = modeOrder.indexOf(prefs.mode);
              if (event.key === "Home") index = 0;
              else if (event.key === "End") index = modeOrder.length - 1;
              else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                index = (index + 1) % modeOrder.length;
              } else {
                index = (index - 1 + modeOrder.length) % modeOrder.length;
              }
              const next = modeOrder[index];
              prefs.mode = next;
              VF.runState.savePrefs(prefs);
              focusAfterRender = `mode-${next}`;
              renderPicker();
            },
          },
          [
            VF.el("h3", { textContent: mode.label }),
            VF.el("p", { class: "mode-blurb", textContent: mode.blurb }),
            VF.el("span", {
              class: "mode-availability",
              textContent: ok
                ? `${have} challenge${have === 1 ? "" : "s"} available`
                : `Needs ${need}, only ${have} available`,
            }),
          ],
        );
        return card;
      }),
    );

    const agentRow = VF.el("div", { class: "picker-row" }, [
      VF.el("span", { class: "picker-label", textContent: "Agent" }),
      VF.el("div", { class: "picker-controls" }, [
        toggle(
          "Any agent",
          prefs.agentMode === 0,
          () => {
            prefs.agentMode = 0;
            VF.runState.savePrefs(prefs);
            renderPicker();
          },
          "",
          "agent-any",
        ),
        toggle(
          "Lock to my agent",
          prefs.agentMode === 1,
          () => {
            prefs.agentMode = 1;
            VF.runState.savePrefs(prefs);
            renderPicker();
          },
          "",
          "agent-lock",
        ),
        prefs.agentMode === 1 ? agentSelect() : null,
      ]),
    ]);

    // The tier decides the *mix*; the star row below decides what's *eligible*.
    // They're independent — Hard with only 1-2★ allowed just means as many 2★ as
    // the pool can give.
    const tierRow = VF.el("div", { class: "picker-row" }, [
      VF.el("span", { class: "picker-label", textContent: "Mix" }),
      VF.el(
        "div",
        { class: "picker-controls" },
        VF.runState.TIERS.map((tier, index) =>
          toggle(
            tier.label,
            prefs.tier === index,
            () => {
              prefs.tier = index;
              VF.runState.savePrefs(prefs);
              renderPicker();
            },
            `tier-toggle tier-toggle--${tier.id}`,
            `tier-${index}`,
          ),
        ),
      ),
    ]);

    const diffRow = VF.el("div", { class: "picker-row" }, [
      VF.el("span", { class: "picker-label", textContent: "Allowed" }),
      VF.el(
        "div",
        { class: "picker-controls" },
        [1, 2, 3, 4].map((d) =>
          toggle(
            "★".repeat(d),
            Boolean(prefs.diffMask & (1 << (d - 1))),
            () => {
              const next = prefs.diffMask ^ (1 << (d - 1));
              if (!next) return; // never let every difficulty be switched off
              prefs.diffMask = next;
              VF.runState.savePrefs(prefs);
              renderPicker();
            },
            `difficulty-toggle difficulty-toggle--${d}`,
            `diff-${d}`,
          ),
        ),
      ),
    ]);

    const optRow = VF.el("div", { class: "picker-row" }, [
      VF.el("span", { class: "picker-label", textContent: "Options" }),
      VF.el("div", { class: "picker-controls" }, [
        toggle(
          "Free centre square",
          Boolean(prefs.opts & VF.seed.OPT_FREE_CENTER),
          () => {
            prefs.opts ^= VF.seed.OPT_FREE_CENTER;
            VF.runState.savePrefs(prefs);
            renderPicker();
          },
          "",
          "opt-free",
        ),
        toggle(
          "No meme challenges",
          Boolean(prefs.opts & VF.seed.OPT_NO_MEME),
          () => {
            prefs.opts ^= VF.seed.OPT_NO_MEME;
            VF.runState.savePrefs(prefs);
            renderPicker();
          },
          "",
          "opt-nomeme",
        ),
        toggle(
          "Include my own challenges",
          Boolean(prefs.local),
          () => {
            prefs.local = !prefs.local;
            VF.runState.savePrefs(prefs);
            renderPicker();
          },
          "",
          "opt-local",
        ),
      ]),
    ]);

    const { have, need } = availability(prefs.mode);
    const needsAgent = prefs.agentMode === 1 && !lockedAgent;
    const blocked = needsAgent || have < need;

    const startBtn = VF.el("button", {
      type: "button",
      id: "challenge-start",
      textContent: `Start ${modeOf(prefs.mode).label}`,
      disabled: blocked,
      dataset: { focusKey: "start" },
      onClick: () => startRun(prefs.mode),
    });

    const blockedReason = blocked
      ? VF.el("span", {
          class: "picker-blocked",
          role: "status",
          textContent: needsAgent
            ? "Pick an agent above, or switch to Any agent."
            : `Only ${have} challenge${have === 1 ? "" : "s"} available — this mode needs ${need}.`,
        })
      : null;

    pickerEl.append(
      VF.el("header", { class: "picker-header" }, [
        VF.el("h2", { textContent: "Challenges" }),
        VF.el("p", {
          class: "picker-subtitle",
          textContent: prefs.local
            ? "Using your own pool — this card can't be shared."
            : "Official pool. Share the link and everyone gets the same card.",
        }),
      ]),
      modeCards,
      VF.el("div", { class: "picker-rows" }, [agentRow, tierRow, diffRow, optRow]),
      VF.el("div", { class: "picker-actions" }, [
        startBtn,
        blockedReason,
        VF.el("button", {
          type: "button",
          class: "run-action",
          textContent: "Challenge pool",
          dataset: { focusKey: "manage", overlayOpener: "manage-overlay" },
          onClick: VF.manage.open,
        }),
        VF.el("button", {
          type: "button",
          class: "run-action",
          textContent: "Back",
          dataset: { focusKey: "back" },
          onClick: () => VF.router.go("landing"),
        }),
      ]),
    );

    if (previousFocus) {
      const target = pickerEl.querySelector(`[data-focus-key="${previousFocus}"]`);
      if (target) target.focus();
    }
  }

  function toggle(label, active, onClick, extraClass, focusKey) {
    return VF.el("button", {
      type: "button",
      class: `picker-toggle${active ? " is-active" : ""}${extraClass ? ` ${extraClass}` : ""}`,
      "aria-pressed": String(active),
      textContent: label,
      dataset: focusKey ? { focusKey } : undefined,
      onClick,
    });
  }

  function agentSelect() {
    const select = VF.el("select", {
      class: "picker-select",
      "aria-label": "Which agent to lock challenges to",
      dataset: { focusKey: "agent-select" },
      onChange() {
        lockedAgent = select.value || null;
        VF.runState.saveLockedAgent(lockedAgent);
        renderPicker();
      },
    });
    select.appendChild(VF.el("option", { value: "", textContent: "Pick an agent…" }));
    for (const agent of VF.cardsData) {
      select.appendChild(VF.el("option", { value: agent.title, textContent: agent.title }));
    }
    select.value = lockedAgent ?? "";
    return select;
  }

  function renderRun() {
    if (!runRootEl) return;
    teardown();

    const rawSaved = VF.store.read("challenges/run", null);
    const state = VF.runState.loadRun();
    if (!state) {
      VF.router.go("modes", { replace: true });
      if (rawSaved) {
        showBanner("That saved card couldn't be loaded — pick a mode to start a new one.", "warn");
      }
      return;
    }
    const sharedParam = VF.router.seedParam();
    if (sharedParam && state.seed !== sharedParam) {
      // A shared link failed to adopt (stale/unbuildable); don't let an
      // unrelated saved run masquerade as the card at that link.
      VF.router.go("modes", { replace: true });
      return;
    }
    const seedObj = VF.seed.decodeSeed(state.seed);
    if (!seedObj) {
      VF.router.go("modes", { replace: true });
      showBanner("That card's seed isn't valid. Pick a mode to start a new one.", "warn");
      return;
    }
    const compat = VF.seed.compatibility(seedObj);
    if (!compat.ok) {
      VF.router.go("modes", { replace: true });
      showBanner(
        "This card was made with a newer challenge list — refresh the page to catch up.",
        "warn",
      );
      return;
    }

    const mode = modeOf(state.mode);
    // Lets the stylesheet size the container per mode — bingo wants to match its
    // square grid, the others want the full width.
    runRootEl.dataset.mode = state.mode;
    mode.render(runRootEl, state, makeApi(state));
  }

  // ------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------

  /** Opens the challenge screen, optionally carrying over the agent just spun. */
  function open({ agent } = {}) {
    // Reload before writing. The challenge-pool overlay also persists prefs (it
    // switches the custom pool on when you add your first challenge), so saving
    // the stale module copy here quietly reverted that.
    prefs = VF.runState.loadPrefs();
    if (agent) {
      lockedAgent = agent;
      VF.runState.saveLockedAgent(lockedAgent);
    }
    if (agent && prefs.agentMode === 0) {
      // Coming straight off a spin, locking to that agent is the obvious intent.
      prefs.agentMode = 1;
      VF.runState.savePrefs(prefs);
    }
    VF.router.go("modes");
  }

  /**
   * Straight from the spin result into a run, using the saved mode and settings.
   * Going spin -> picker -> start made rolling an agent and then playing a
   * challenge with it feel like two unrelated features.
   */
  function quickStart(agent) {
    prefs = VF.runState.loadPrefs();
    if (agent) {
      lockedAgent = agent;
      VF.runState.saveLockedAgent(lockedAgent);
      prefs.agentMode = 1;
      VF.runState.savePrefs(prefs);
    }
    const { have, need } = availability(prefs.mode);
    if (have < need) {
      // Not enough challenges for the saved mode — let them sort it out in the
      // picker rather than failing silently.
      open({ agent });
      return;
    }
    startRun(prefs.mode);
  }

  /** Label for the post-spin button, e.g. "Start Bingo". */
  const quickStartLabel = () => `Start ${modeOf(VF.runState.loadPrefs().mode).label}`;

  /**
   * A `?c=` link means someone else built this card. Rebuild it from their seed
   * rather than whatever this browser had saved.
   */
  function adoptSharedSeed() {
    const params = new URLSearchParams(location.search);
    if (!params.has("c")) return false;
    const seedStr = params.get("c");
    if (!seedStr) {
      showBanner("That share link isn't valid.", "warn");
      VF.router.setSeedParam(null);
      return false;
    }

    const seedObj = VF.seed.decodeSeed(seedStr);
    if (!seedObj) {
      showBanner("That share link isn't valid.", "warn");
      VF.router.setSeedParam(null);
      return false;
    }

    const compat = VF.seed.compatibility(seedObj);
    if (!compat.ok) {
      showBanner(
        "This card was made with a newer challenge list — refresh the page to catch up.",
        "warn",
      );
      return false;
    }

    const existing = VF.runState.loadRun();
    if (existing && existing.seed === seedStr) {
      // Same card, already in progress — keep the marks. Only re-show the
      // shared banner if this run actually originated from a shared link;
      // otherwise reloading your own official card falsely calls it shared.
      if (existing.shared === true) showSharedBanner();
      return true;
    }

    const mode = modeOf(seedObj.modeName);
    const pool = poolFor({ seedObj, local: false });
    const state = mode.build({
      seedStr,
      seed: { ...seedObj, shared: true },
      pool,
      agent: seedObj.agentMode === 1 ? lockedAgent : null,
    });
    if (!state) {
      showBanner("That card can't be built from the current challenge list.", "warn");
      return false;
    }
    state.local = false;
    VF.runState.saveRun(state);
    showSharedBanner();
    return true;
  }

  function showSharedBanner() {
    showBanner(
      "Shared card — official challenge list. Your local filters are ignored so everyone sees the same thing.",
      "info",
    );
  }

  function init() {
    prefs = VF.runState.loadPrefs();
    lockedAgent = VF.runState.loadLockedAgent() || VF.spin.getLastAgent();

    const adopted = adoptSharedSeed();

    VF.router.onRoute((screen) => {
      VF.manage?.close();
      VF.agentPool?.close();
      if (screen === "modes") {
        if (!booting) hideBannerIfLocal();
        renderPicker();
        teardown();
      } else if (screen === "run") {
        renderRun();
      } else {
        teardown();
        if (!booting) hideBanner();
        VF.spin.backToLanding();
      }
    });

    VF.router.init();

    if (adopted && VF.router.current() !== "run") VF.router.go("run");
    booting = false;
  }

  function hideBannerIfLocal() {
    if (!VF.router.seedParam()) hideBanner();
  }

  VF.challenges = { open, init, renderPicker, startRun, quickStart, quickStartLabel };
})(window.VF);
