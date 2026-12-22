// gauntlet.js — race mode. One challenge at a time, most points in a match wins.
//
// The whole queue is generated up front from the seed rather than drawn one at a
// time, so everyone racing the same link sees the same sequence and a refresh
// mid-match resumes exactly where it left off.

(function (VF) {
  "use strict";

  const QUEUE_LEN = 40; // ~2 draws a round across a 25-round match

  /** Looser than bingo's cap — the queue is 40 long, so 2 would be stifling. */
  const MAX_PER_FAMILY = 4;

  function build({ seedStr, seed, pool, agent }) {
    const objectives = pool.filter((e) => e.kind === "objective");
    if (objectives.length < 5) return null;

    const rng = VF.seed.seedRng(seedStr, "gauntlet:queue");
    const draw = { ...seed, maxPerFamily: MAX_PER_FAMILY, seen: new Map() };
    const queue = VF.runState
      .pickEntries(objectives, Math.min(QUEUE_LEN, objectives.length), rng, draw)
      .map((e) => e.id);

    return {
      v: VF.runState.STATE_VERSION,
      mode: "gauntlet",
      seed: seedStr,
      shared: Boolean(seed.shared),
      agent: agent ?? null,
      queue,
      cursor: 0,
      skipUsedOnCurrent: false,
      completed: [],
      skipped: [],
      events: [],
      score: 0,
      finished: false,
      startedAt: Date.now(),
      pausedAt: null,
      accumulatedMs: 0,
      updatedAt: Date.now(),
    };
  }

  const score = (state) => state.score;

  function elapsedMs(state) {
    if (state.finished || state.pausedAt) return state.accumulatedMs || 0;
    return (state.accumulatedMs || 0) + (Date.now() - state.startedAt);
  }

  function advance(state) {
    state.cursor += 1;
    // Fresh skip budget only after you actually complete something.
    state.skipUsedOnCurrent = false;
    if (state.cursor >= state.queue.length) {
      state.accumulatedMs = elapsedMs(state);
      state.finished = true;
    }
    return state;
  }

  function ensureEvents(state) {
    if (Array.isArray(state.events)) return state.events;
    state.events = [
      ...state.completed.map((c) => ({ id: c.id, at: c.at || 0, kind: "done", points: c.points })),
      ...state.skipped.map((id, i) => ({
        id,
        at: (state.startedAt || 0) + i,
        kind: "skipped",
        points: 0,
      })),
    ].sort((a, b) => a.at - b.at);
    return state.events;
  }

  function completeCurrent(state) {
    const id = state.queue[state.cursor];
    if (!id || state.finished) return state;
    const entry = VF.runState.entryFor(state, id);
    const at = Date.now();
    const events = ensureEvents(state);
    state.completed.push({ id, at, points: entry.points });
    events.push({ id, at, kind: "done", points: entry.points });
    state.score += entry.points;
    return advance(state);
  }

  /**
   * One skip per draw. The skipped challenge scores nothing, and — crucially —
   * `skipUsedOnCurrent` is NOT reset here, so the replacement can't be skipped
   * too. Without that you could burn the whole queue looking for a free 100.
   */
  function skipCurrent(state) {
    if (state.skipUsedOnCurrent || state.finished) return state;
    const id = state.queue[state.cursor];
    if (!id) return state;
    const at = Date.now();
    const events = ensureEvents(state);
    state.skipped.push(id);
    events.push({ id, at, kind: "skipped", points: 0 });
    state.skipUsedOnCurrent = true;
    state.cursor += 1;
    if (state.cursor >= state.queue.length) {
      state.accumulatedMs = elapsedMs(state);
      state.finished = true;
    }
    return state;
  }

  function render(root, state, api) {
    root.innerHTML = "";

    const scoreEl = VF.el("span", { class: "run-score-value" });
    const setScore = VF.tamper.watchScore(scoreEl);
    api.onTeardown(setScore.stop);
    const timerEl = VF.el("span", { class: "run-stat-value" });
    const doneEl = VF.el("span", { class: "run-stat-value" });

    const header = VF.el("div", { class: "run-header" }, [
      VF.el("div", { class: "run-title" }, [
        VF.el("h2", { textContent: "Gauntlet" }),
        api.subtitle(state),
      ]),
      VF.el("div", { class: "run-stats" }, [
        VF.el("div", { class: "run-stat" }, [
          VF.el("span", { class: "run-stat-label", textContent: "Time" }),
          timerEl,
        ]),
        VF.el("div", { class: "run-stat" }, [
          VF.el("span", { class: "run-stat-label", textContent: "Done" }),
          doneEl,
        ]),
        VF.el("div", { class: "run-stat run-stat--score" }, [
          VF.el("span", { class: "run-stat-label", textContent: "Score" }),
          scoreEl,
        ]),
      ]),
    ]);

    const cardEl = VF.el("div", { class: "gauntlet-card" });
    const completeBtn = VF.el("button", {
      type: "button",
      class: "gauntlet-action gauntlet-action--done",
      textContent: "Completed",
      onClick() {
        completeCurrent(state);
        api.save(state);
        VF.audio.cue("complete");
        api.shake();
        sync();
      },
    });
    const skipBtn = VF.el("button", {
      type: "button",
      class: "gauntlet-action gauntlet-action--skip",
      onClick() {
        skipCurrent(state);
        api.save(state);
        VF.audio.cue("skip");
        sync();
      },
    });
    const pauseBtn = VF.el("button", {
      type: "button",
      class: "gauntlet-action gauntlet-action--pause",
      onClick() {
        if (state.finished) return;
        if (state.pausedAt) {
          state.startedAt = Date.now();
          state.pausedAt = null;
        } else {
          state.accumulatedMs = elapsedMs(state);
          state.pausedAt = Date.now();
        }
        api.save(state);
        sync();
      },
    });

    const actions = VF.el("div", { class: "gauntlet-actions" }, [completeBtn, skipBtn, pauseBtn]);
    const history = VF.el("ol", { class: "gauntlet-history" });

    function renderCard() {
      cardEl.innerHTML = "";
      if (state.finished) {
        const minutes = elapsedMs(state) / 60000;
        cardEl.append(
          VF.el("div", { class: "gauntlet-summary" }, [
            VF.el("h3", { textContent: "Run complete" }),
            VF.el("p", {
              class: "gauntlet-summary-score",
              textContent: `${state.score} points`,
            }),
            VF.el("p", {
              class: "gauntlet-summary-line",
              textContent:
                `${state.completed.length} completed · ${state.skipped.length} skipped · ` +
                `${VF.runState.formatDuration(elapsedMs(state))} elapsed`,
            }),
            VF.el("p", {
              class: "gauntlet-summary-line",
              textContent: `${minutes > 0 ? Math.round(state.score / minutes) : 0} points per minute`,
            }),
          ]),
        );
        return;
      }

      const entry = VF.runState.entryFor(state, state.queue[state.cursor]);
      const agent = state.agent ? VF.AGENTS_BY_TITLE.get(state.agent) : null;
      cardEl.append(
        VF.el("div", { class: "gauntlet-body" }, [
          VF.icons.render(entry, agent, "large"),
          VF.el("div", { class: "gauntlet-copy" }, [
            VF.el("span", {
              class: "gauntlet-index",
              textContent: `Challenge ${state.cursor + 1} of ${state.queue.length}`,
            }),
            VF.el("p", { class: "gauntlet-text", textContent: entry.text }),
            VF.runState.metaRow(entry),
          ]),
        ]),
      );
    }

    function historyEvents() {
      if (Array.isArray(state.events) && state.events.length) return state.events;
      // Older saved runs predate `events`; keep them rendering without crashing.
      return [
        ...state.completed.map((c) => ({ id: c.id, at: c.at || 0, kind: "done", points: c.points })),
        ...state.skipped.map((id, i) => ({
          id,
          at: state.startedAt || 0,
          kind: "skipped",
          points: 0,
          order: i,
        })),
      ].sort((a, b) => a.at - b.at || (a.order ?? 0) - (b.order ?? 0));
    }

    function renderHistory() {
      history.innerHTML = "";
      const rows = historyEvents();
      for (const row of rows.slice(-12).reverse()) {
        const done = row.kind === "done";
        const entry = VF.runState.entryFor(state, row.id);
        history.appendChild(
          VF.el(
            "li",
            { class: done ? "history-row is-done" : "history-row is-skipped" },
            [
              VF.el("span", { class: "history-text", textContent: entry.text }),
              VF.el("span", {
                class: "history-points",
                textContent: done ? `+${row.points}` : "skipped",
              }),
            ],
          ),
        );
      }
    }

    function sync() {
      setScore(state.score);
      doneEl.textContent = String(state.completed.length);
      timerEl.textContent = VF.runState.formatDuration(elapsedMs(state));
      pauseBtn.textContent = state.finished ? "Pause" : state.pausedAt ? "Resume" : "Pause";
      pauseBtn.disabled = state.finished;
      completeBtn.disabled = state.finished || Boolean(state.pausedAt);
      skipBtn.disabled = state.finished || state.skipUsedOnCurrent || Boolean(state.pausedAt);
      skipBtn.textContent = !state.finished && state.skipUsedOnCurrent ? "Skip used" : "Skip";
      skipBtn.title = state.finished
        ? "Run complete"
        : state.skipUsedOnCurrent
          ? "You already skipped — complete this one to get your skip back"
          : "One skip per draw. Skipped challenges score nothing.";
      renderCard();
      renderHistory();
    }

    root.append(header, cardEl, actions, history, api.footer(state));
    sync();

    // Only timestamps are stored, so the clock survives a refresh.
    const tick = setInterval(() => {
      if (!state.pausedAt && !state.finished) {
        timerEl.textContent = VF.runState.formatDuration(elapsedMs(state));
      }
    }, 500);
    api.onTeardown(() => clearInterval(tick));
  }

  VF.modes = VF.modes || {};
  VF.modes.gauntlet = {
    label: "Gauntlet",
    blurb: "One challenge at a time. One skip per draw. Most points in a match wins.",
    needs: () => 5,
    kind: "objective",
    build,
    render,
    score,
    completeCurrent,
    skipCurrent,
    elapsedMs,
  };
})(window.VF);
