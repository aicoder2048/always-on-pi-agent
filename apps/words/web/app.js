(() => {
  const $ = (id) => document.getElementById(id);
  const text = (id, value) => {
    const el = $(id);
    if (el) el.textContent = String(value ?? "");
  };
  const node = (tag, value, klass) => {
    const el = document.createElement(tag);
    if (value !== undefined && value !== null) el.textContent = String(value);
    if (klass) el.className = klass;
    return el;
  };
  const btn = (label, run, klass = "btn") => {
    const el = node("button", label, klass);
    el.type = "button";
    el.addEventListener("click", run);
    return el;
  };

  let state = null;
  let pageIndex = 0;
  let activeFilter = "all";
  let activeSort = "book";
  let expandedWord = "";
  let displayedQuiz = null;
  let displayedKey = "";
  let dirty = false;
  let addRevision = null;
  let renderedBookKey = "";
  let renderedProgressKey = "";
  let choicesKey = "";
  let intervalDirty = false;
  let inFlight = false;
  let speakingWord = "";

  const pageSize = 15;
  const sectionKey = "section:" + location.pathname;
  const themeKey = "qingniao-words-theme";
  const speechKey = "qingniao-words-speech";

  // ==================== THEME ====================
  function syncThemeButton() {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    text("theme-icon", current === "dark" ? "☾" : "☀");
    text("theme-label", current === "dark" ? "深色" : "浅色");
  }
  $("theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(themeKey, next);
    } catch (_e) {}
    syncThemeButton();
  });
  syncThemeButton();

  // ==================== CONFIRM DIALOG ====================
  let dialogResolve = null;
  const dialog = $("confirm-dialog");
  function finishDialog(ok) {
    if (dialog.open) dialog.close();
    const resolve = dialogResolve;
    dialogResolve = null;
    if (resolve) resolve(ok);
  }
  $("confirm-cancel").addEventListener("click", () => finishDialog(false));
  $("confirm-close").addEventListener("click", () => finishDialog(false));
  $("confirm-ok").addEventListener("click", () => finishDialog(true));
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    finishDialog(false);
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) finishDialog(false);
  });

  function confirmModal({ title, body, note = "", confirmLabel = "确认", tone = "primary" }) {
    if (typeof dialog.showModal !== "function") {
      return Promise.resolve(window.confirm(body));
    }
    text("confirm-title", title);
    text("confirm-body", body);
    const noteEl = $("confirm-note");
    noteEl.hidden = !note;
    noteEl.textContent = note;
    const okBtn = $("confirm-ok");
    okBtn.textContent = confirmLabel;
    okBtn.className = tone === "danger" ? "btn danger solid" : "btn primary";
    dialog.showModal();
    okBtn.focus();
    return new Promise((resolve) => {
      dialogResolve = resolve;
    });
  }

  // ==================== CLIPBOARD HELPER ====================
  async function copyCommand(command, buttonEl) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(command);
        const orig = buttonEl.textContent;
        buttonEl.textContent = "已复制";
        setTimeout(() => {
          buttonEl.textContent = orig;
        }, 1600);
        return;
      }
    } catch (_e) {}
    text("notice", "请手动复制：" + command);
  }

  // ==================== SPEECH SYNTHESIS ====================
  function loadSpeechPrefs() {
    try {
      const parsed = JSON.parse(localStorage.getItem(speechKey) || "{}");
      return {
        voice: typeof parsed.voice === "string" ? parsed.voice : "",
        rate: [0.75, 0.9, 1, 1.15].includes(parsed.rate) ? parsed.rate : 1,
      };
    } catch (_e) {
      return { voice: "", rate: 1 };
    }
  }
  let speechPrefs = loadSpeechPrefs();
  function saveSpeechPrefs() {
    try {
      localStorage.setItem(speechKey, JSON.stringify(speechPrefs));
    } catch (_e) {}
  }

  function populateVoices() {
    const select = $("speech-voice");
    if (!("speechSynthesis" in window)) {
      select.replaceChildren(node("option", "当前浏览器不支持语音朗读"));
      select.disabled = true;
      $("speech-test").disabled = true;
      text("speech-status", "浏览器未提供 Web Speech API。");
      return;
    }
    const all = window.speechSynthesis.getVoices() || [];
    const english = all.filter((v) => /^en[-_]/i.test(v.lang));
    const list = english.length ? english : all;
    const options = [node("option", "自动选择英语语音（默认 en-US）")];
    options[0].value = "";
    for (const v of list) {
      const opt = node("option", v.name + " (" + v.lang + ")");
      opt.value = v.name;
      options.push(opt);
    }
    select.replaceChildren(...options);
    select.value = list.some((v) => v.name === speechPrefs.voice) ? speechPrefs.voice : "";
    text("speech-status", list.length ? "已检测到 " + list.length + " 个可用语音。" : "使用浏览器默认英语语音。");
  }

  function syncSpeechRateButtons() {
    document.querySelectorAll("#speech-rate-group [data-rate]").forEach((el) => {
      el.setAttribute("aria-pressed", String(Number(el.dataset.rate) === speechPrefs.rate));
    });
  }

  if ("speechSynthesis" in window) {
    populateVoices();
    window.speechSynthesis.onvoiceschanged = populateVoices;
  } else {
    populateVoices();
  }
  syncSpeechRateButtons();

  $("speech-voice").addEventListener("change", (e) => {
    speechPrefs.voice = e.target.value;
    saveSpeechPrefs();
  });
  document.querySelectorAll("#speech-rate-group [data-rate]").forEach((el) => {
    el.addEventListener("click", () => {
      speechPrefs.rate = Number(el.dataset.rate);
      saveSpeechPrefs();
      syncSpeechRateButtons();
    });
  });
  $("speech-test").addEventListener("click", () => say("Practice makes progress."));

  function say(phrase, triggerBtn) {
    if (!("speechSynthesis" in window)) {
      text("notice", "当前浏览器不支持语音朗读。");
      return;
    }
    const utterance = new SpeechSynthesisUtterance(phrase);
    utterance.lang = "en-US";
    utterance.rate = speechPrefs.rate;
    if (speechPrefs.voice) {
      const match = (window.speechSynthesis.getVoices() || []).find((v) => v.name === speechPrefs.voice);
      if (match) {
        utterance.voice = match;
        utterance.lang = match.lang || "en-US";
      }
    }
    document.querySelectorAll(".speak-btn.speaking").forEach((el) => el.classList.remove("speaking"));
    speakingWord = phrase;
    if (triggerBtn) triggerBtn.classList.add("speaking");
    utterance.onend = utterance.onerror = () => {
      speakingWord = "";
      if (triggerBtn) triggerBtn.classList.remove("speaking");
    };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }

  // ==================== FORMATTERS ====================
  const formatDate = (value) =>
    new Date(value).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  function formatRelative(due, now = Date.now()) {
    const diff = due - now;
    if (diff <= 0) return "已到期";
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return mins + " 分钟后";
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + " 小时后";
    const days = Math.ceil(hours / 24);
    if (days <= 7) return days + " 天后";
    return formatDate(due);
  }

  function intervalText(ms) {
    return ms % 3600000 === 0 ? "每 " + ms / 3600000 + " 小时" : "每 " + ms / 60000 + " 分钟";
  }

  function timerDue(timer) {
    if (timer.paused) return "已暂停";
    if (timer.due === null) return "未设置";
    return "下次检查 " + formatDate(timer.due) + "（" + formatRelative(timer.due) + "）";
  }

  function stageDots(stage, mastered, fresh) {
    const wrap = node("span", undefined, "stage-dots");
    wrap.title = fresh ? "未学" : mastered ? "已掌握（第 5 轮）" : "第 " + stage + " / 5 轮";
    for (let i = 0; i < 5; i++) {
      const dot = document.createElement("i");
      if (mastered) dot.className = "mastered";
      else if (!fresh && i < stage) dot.className = "on";
      wrap.append(dot);
    }
    return wrap;
  }

  // ==================== NAVIGATION ====================
  function tab(name) {
    sessionStorage.setItem(sectionKey, name);
    document.querySelectorAll("[data-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.tab === name));
    });
    ["library", "practice", "progress", "settings"].forEach((id) => {
      $(id).hidden = id !== name;
    });
    if (name === "practice" && displayedQuiz && !$("quiz-live").hidden) {
      setTimeout(() => $("answer").focus(), 30);
    }
  }
  document.querySelectorAll("[data-tab]").forEach((b) => {
    b.addEventListener("click", () => tab(b.dataset.tab));
  });
  $("go-practice").addEventListener("click", () => tab("practice"));
  $("view-feedback").addEventListener("click", () => tab("progress"));
  $("recent-to-progress").addEventListener("click", () => tab("progress"));
  $("edit-prefs-link").addEventListener("click", () => {
    tab("settings");
    setTimeout(() => $("pref-key").focus(), 40);
  });

  // Global "/" search shortcut when in library
  document.addEventListener("keydown", (e) => {
    if (
      e.key === "/" &&
      !$("library").hidden &&
      !dialog.open &&
      !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")
    ) {
      e.preventDefault();
      $("search").focus();
    }
  });

  // ==================== SAFE ACTION RUNNER ====================
  async function runAction(action, objectId, args = {}, lockButtons = []) {
    if (inFlight) return false;
    inFlight = true;
    const prevStates = lockButtons.map((el) => [el, el.disabled]);
    lockButtons.forEach((el) => {
      el.disabled = true;
    });
    try {
      return await aoa.act(action, objectId, args);
    } finally {
      inFlight = false;
      prevStates.forEach(([el, wasDisabled]) => {
        el.disabled = wasDisabled;
      });
    }
  }

  // ==================== LIBRARY VIEW ====================
  function isDue(w, now) {
    return !w.fresh && !w.mastered && w.due !== null && w.due <= now;
  }

  function applyFilter(name) {
    activeFilter = name;
    pageIndex = 0;
    document.querySelectorAll("#word-filters [data-filter]").forEach((el) => {
      el.setAttribute("aria-pressed", String(el.dataset.filter === name));
    });
    renderWords();
  }

  document.querySelectorAll("#word-filters [data-filter]").forEach((el) => {
    el.addEventListener("click", () => applyFilter(el.dataset.filter));
  });
  $("kpi-due-btn").addEventListener("click", () => {
    applyFilter("due");
    $("words").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  $("kpi-learned-btn").addEventListener("click", () => {
    applyFilter("mastered");
    $("words").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  $("kpi-mistakes-btn").addEventListener("click", () => {
    applyFilter("mistakes");
    $("words").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });

  $("word-sort").addEventListener("change", (e) => {
    activeSort = e.target.value;
    pageIndex = 0;
    renderWords();
  });

  $("search").addEventListener("input", () => {
    $("search-clear").hidden = !$("search").value;
    pageIndex = 0;
    renderWords();
  });
  $("search-clear").addEventListener("click", () => {
    $("search").value = "";
    $("search-clear").hidden = true;
    pageIndex = 0;
    renderWords();
    $("search").focus();
  });

  $("prev-page").addEventListener("click", () => {
    if (pageIndex > 0) {
      pageIndex--;
      renderWords();
    }
  });
  $("next-page").addEventListener("click", () => {
    pageIndex++;
    renderWords();
  });

  function renderWords() {
    if (!state) return;
    const now = Date.now();
    const b = state.book;
    const query = $("search").value.trim().toLowerCase();

    let countDue = 0;
    let countActive = 0;
    let countFresh = 0;
    let countMastered = 0;
    let countMistakes = 0;
    for (const w of b.words) {
      if (w.fresh) countFresh++;
      else if (w.mastered) countMastered++;
      else {
        countActive++;
        if (isDue(w, now)) countDue++;
      }
      if (w.last_mistake) countMistakes++;
    }
    text("count-all", b.words.length);
    text("count-due", countDue);
    text("count-active", countActive);
    text("count-fresh", countFresh);
    text("count-mastered", countMastered);
    text("count-mistakes", countMistakes);

    const filtered = b.words.filter((w) => {
      if (activeFilter === "due" && !isDue(w, now)) return false;
      if (activeFilter === "active" && (w.fresh || w.mastered)) return false;
      if (activeFilter === "fresh" && !w.fresh) return false;
      if (activeFilter === "mastered" && !w.mastered) return false;
      if (activeFilter === "mistakes" && !w.last_mistake) return false;
      if (!query) return true;
      return (w.word + " " + w.meanings.join(" ")).toLowerCase().includes(query);
    });

    const sorted = filtered.slice();
    if (activeSort === "due") {
      sorted.sort((a, c) => {
        const ra = isDue(a, now) ? 0 : !a.fresh && !a.mastered ? 1 : a.fresh ? 2 : 3;
        const rc = isDue(c, now) ? 0 : !c.fresh && !c.mastered ? 1 : c.fresh ? 2 : 3;
        if (ra !== rc) return ra - rc;
        if (ra <= 1) return (a.due ?? Infinity) - (c.due ?? Infinity);
        return a.word.localeCompare(c.word);
      });
    } else if (activeSort === "stage") {
      sorted.sort((a, c) => {
        const sa = a.fresh ? -1 : a.mastered ? 6 : a.stage;
        const sc = c.fresh ? -1 : c.mastered ? 6 : c.stage;
        return sc - sa || a.word.localeCompare(c.word);
      });
    } else if (activeSort === "alpha") {
      sorted.sort((a, c) => a.word.localeCompare(c.word));
    }

    const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
    pageIndex = Math.min(pageIndex, pages - 1);
    const start = pageIndex * pageSize;
    const slice = sorted.slice(start, start + pageSize);

    text("word-count", "显示 " + sorted.length + " / 共 " + b.total + " 词");
    text(
      "pages",
      sorted.length
        ? "第 " + (start + 1) + "–" + (start + slice.length) + " 词 · 第 " + (pageIndex + 1) + " / " + pages + " 页"
        : "0 / 0",
    );
    $("prev-page").disabled = pageIndex === 0;
    $("next-page").disabled = pageIndex + 1 >= pages;

    const items = slice.map((w) => {
      const item = node("div", undefined, "word-item");
      const row = node("div", undefined, "word-row");

      const termCol = node("div", undefined, "word-term-col");
      const termLine = node("div", undefined, "word-term-line");
      termLine.append(node("span", w.word, "word-term"));
      if (w.last_mistake) termLine.append(node("span", "有错题", "pill danger"));
      termCol.append(termLine);

      const meaningCol = node("div", w.meanings.join("、"), "word-meaning");

      const stageCol = node("div", undefined, "stage-col");
      stageCol.append(stageDots(w.stage, w.mastered, w.fresh));
      let statusLabel = "未学";
      let statusTone = "pill subtle";
      if (w.mastered) {
        statusLabel = "已掌握";
        statusTone = "pill success";
      } else if (!w.fresh) {
        const dueNow = isDue(w, now);
        statusLabel = "第 " + w.stage + " 轮 · " + (dueNow ? "已到期" : formatRelative(w.due, now));
        statusTone = dueNow ? "pill gold" : "pill accent";
      }
      stageCol.append(node("span", statusLabel, statusTone));

      const actions = node("div", undefined, "word-actions");
      const speakBtn = btn("🔊", () => say(w.word, speakBtn), "btn sm speak-btn");
      speakBtn.title = "朗读 " + w.word;
      speakBtn.setAttribute("aria-label", "朗读 " + w.word);
      if (speakingWord === w.word) speakBtn.classList.add("speaking");

      const isOpen = expandedWord === w.word;
      const detailBtn = btn(isOpen ? "收起" : "详情", () => {
        expandedWord = expandedWord === w.word ? "" : w.word;
        renderWords();
      }, "btn sm");

      const deleteBtn = btn(
        "删除",
        async () => {
          const confirmed = await confirmModal({
            title: "申请删除单词",
            body: "确认请求删除「" + w.word + "」？",
            note: "删除操作遵循工具审批规则，可能需要回到青鸟 TUI 用 /aoa:alwayson inbox 批准；已有学习成绩会保留。",
            confirmLabel: "提交删除申请",
            tone: "danger",
          });
          if (confirmed) runAction("delete-word", w.word, { revision: b.revision }, [deleteBtn]);
        },
        "btn sm danger",
      );

      actions.append(speakBtn, detailBtn, deleteBtn);
      row.append(termCol, meaningCol, stageCol, actions);
      item.append(row);

      if (isOpen) {
        const drawer = node("div", undefined, "word-drawer");
        const detailMeta = w.fresh
          ? "状态：尚未学习（将在后续新词额度中安排）"
          : w.mastered
            ? "状态：已掌握（完成全部 5 轮间隔复习）"
            : "状态：第 " + w.stage + " 轮 · 下次复习时间：" + formatDate(w.due);
        drawer.append(node("div", detailMeta));
        if (w.last_mistake) {
          drawer.append(node("div", "最近错题记录：" + w.last_mistake, "muted"));
        }
        const drawerActions = node("div", undefined, "row");
        drawerActions.append(
          btn(
            "+ 补充释义",
            () => {
              $("add-word").value = w.word;
              addRevision ??= state?.book.revision;
              $("add-meaning").focus();
              $("add-form").scrollIntoView({ behavior: "smooth", block: "center" });
            },
            "btn sm",
          ),
        );
        drawer.append(drawerActions);
        item.append(drawer);
      }

      return item;
    });

    $("words").replaceChildren(
      ...(items.length ? items : [node("p", "当前筛选条件下没有匹配的单词。", "muted small")]),
    );
  }

  for (const id of ["add-word", "add-meaning"]) {
    $(id).addEventListener("input", () => {
      addRevision ??= state?.book.revision;
      if (!$("add-word").value && !$("add-meaning").value) addRevision = null;
    });
  }

  $("add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state) return;
    const ok = await runAction(
      "add-word",
      "book",
      {
        word: $("add-word").value,
        meaning: $("add-meaning").value,
        revision: addRevision ?? state.book.revision,
      },
      [$("add-submit")],
    );
    if (ok) {
      e.target.reset();
      addRevision = null;
    }
  });

  $("switch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state) return;
    const select = $("book-choice");
    const option = select.selectedOptions[0];
    if (!option) return;
    const revision = state.book.revision;
    const confirmed = await confirmModal({
      title: "切换词表",
      body: "确认将当前词表替换为「" + option.textContent + "」？",
      note: "已有单词成绩、复习进度和尚未完成的练习都会完整保留。",
      confirmLabel: "确认切换",
    });
    if (confirmed) {
      await runAction("switch-book", select.value, { revision, confirm: true }, [$("switch-submit")]);
    }
  });

  function renderBookChoices(b) {
    const key = b.title + "|" + b.choices.map((c) => c.id + ":" + c.count).join(",");
    if (key === choicesKey) return;
    choicesKey = key;
    const full = b.choices.filter((c) => c.edition !== "demo");
    const demo = b.choices.filter((c) => c.edition === "demo");
    const select = $("book-choice");
    const prev = select.value;
    const makeOption = (c) => {
      const label = typeof c.count === "number" ? c.title + " · " + c.count + " 词" : c.title;
      const opt = node("option", label);
      opt.value = c.id;
      return opt;
    };
    const groups = [];
    if (full.length) {
      const g = node("optgroup");
      g.label = "完整词表";
      g.append(...full.map(makeOption));
      groups.push(g);
    }
    if (demo.length) {
      const g = node("optgroup");
      g.label = "课堂演示（精简）";
      g.append(...demo.map(makeOption));
      groups.push(g);
    }
    select.replaceChildren(...groups);
    const matched = b.choices.find((c) => c.title === b.title);
    if (matched) select.value = matched.id;
    else if (prev && b.choices.some((c) => c.id === prev)) select.value = prev;
  }

  function buildApprovalCard(a) {
    const card = node("div", undefined, "approval-card stack-sm");
    const head = node("div", undefined, "row between");
    head.append(
      node("strong", "#" + a.id + " · " + (a.tool || a.kind)),
      node("span", "等待 TUI 审批", "pill gold"),
    );
    card.append(head);
    if (a.input && typeof a.input === "object") {
      card.append(node("div", JSON.stringify(a.input), "mono muted pre"));
    }
    const approveCmd = "/aoa:alwayson inbox approve " + a.id;
    const cmdRow = node("div", undefined, "approval-cmd");
    const copyBtn = btn("复制命令", (e) => copyCommand(approveCmd, e.currentTarget), "btn sm");
    copyBtn.style.flexShrink = "0";
    cmdRow.append(node("code", approveCmd, "mono grow"), copyBtn);
    card.append(cmdRow);
    return card;
  }

  function renderDeletionsAndApprovals(s) {
    const approvals = s.approvals || [];
    $("nav-settings-dot").hidden = !approvals.length;
    $("approval-count").hidden = !approvals.length;
    text("approval-count", approvals.length + " 项待审批");
    text("settings-approval-badge", approvals.length + " 项待审批");

    $("library-approvals").replaceChildren(...approvals.map(buildApprovalCard));
    $("settings-approvals").replaceChildren(
      ...(approvals.length
        ? approvals.map(buildApprovalCard)
        : [node("p", "当前没有等待审批的任务。", "small muted")]),
    );

    const statusMap = {
      waiting: ["等待 TUI 审批", "pill gold"],
      pending: ["已排队", "pill subtle"],
      running: ["执行中", "pill accent"],
      done: ["已删除", "pill success"],
      denied: ["已拒绝", "pill danger"],
      failed: ["未完成", "pill danger"],
    };
    $("deletions").replaceChildren(
      ...(s.deletions.length
        ? s.deletions.map((d) => {
            const row = node("div", undefined, "mistake-card");
            const left = node("div");
            left.append(node("strong", d.word), node("span", "  #" + d.id, "small muted mono"));
            const [label, cls] = statusMap[d.status] || [d.status, "pill subtle"];
            row.append(left, node("span", label, cls));
            return row;
          })
        : [node("p", "暂无删除任务。", "small muted")]),
    );
  }

  // ==================== PRACTICE STUDIO ====================
  $("quiz-start").addEventListener("click", () => runAction("start", "book", {}, [$("quiz-start")]));
  $("quiz-open").addEventListener("click", () => {
    if (state?.available) runAction("open-quiz", String(state.available.id), {}, [$("quiz-open")]);
  });

  $("answer").addEventListener("input", () => {
    dirty = !!$("answer").value.trim();
  });

  $("answer").addEventListener("keydown", (e) => {
    if (!displayedQuiz) return;
    const whole = displayedQuiz.sheet.whole;
    if (whole) {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        $("answer-form").requestSubmit();
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("answer-form").requestSubmit();
    }
  });

  async function quizAct(action, args = {}) {
    if (!displayedQuiz) return;
    const q = displayedQuiz;
    const locks = [$("quiz-answer"), $("quiz-skip"), $("quiz-back"), $("quiz-finish")];
    const ok = await runAction(action, String(q.id), { revision: q.revision, ...args }, locks);
    if (ok) {
      dirty = false;
      $("answer").value = "";
      displayedKey = "";
      renderQuiz();
    }
  }

  $("answer-form").addEventListener("submit", (e) => {
    e.preventDefault();
    quizAct("answer", { answer: $("answer").value });
  });
  $("quiz-back").addEventListener("click", () => quizAct("back"));
  $("quiz-skip").addEventListener("click", () => quizAct("skip"));
  $("quiz-finish").addEventListener("click", async () => {
    const confirmed = await confirmModal({
      title: "退出本轮练习",
      body: "确认退出并放弃这组尚未交卷的练习？",
      note: "已有的历史成绩不会受影响，但本轮尚未提交的作答将不再保留。",
      confirmLabel: "退出练习",
      tone: "danger",
    });
    if (confirmed) quizAct("finish", { confirm: true });
  });
  $("quiz-detach").addEventListener("click", async () => {
    const q = state?.quiz;
    if (!q?.gradeId || q.detached) return;
    const confirmed = await confirmModal({
      title: "后台等待批改",
      body: "确认退出批改等待视图？",
      note: "批改任务 #" + q.gradeId + " 仍会继续在后台执行，完成后可在「学习进度」查看完整反馈。",
      confirmLabel: "后台等待",
    });
    if (confirmed) {
      runAction("finish", String(q.id), { revision: q.revision, confirm: true }, [$("quiz-detach")]);
    }
  });
  $("load-latest").addEventListener("click", async () => {
    if (dirty) {
      const confirmed = await confirmModal({
        title: "查看最新题目",
        body: "当前输入框中有未提交的草稿，切换后将清空草稿并加载最新题目。",
        confirmLabel: "加载最新题目",
      });
      if (!confirmed) return;
    }
    dirty = false;
    $("answer").value = "";
    displayedKey = "";
    renderQuiz();
  });
  $("fill-prior").addEventListener("click", () => {
    if (!displayedQuiz) return;
    const prior = displayedQuiz.sheet.answers[displayedQuiz.sheet.index];
    if (prior && prior !== "（跳过）") {
      $("answer").value = prior;
      dirty = true;
      $("answer").focus();
    }
  });
  $("question-speak").addEventListener("click", () => {
    const qText = $("question").textContent?.trim();
    if (qText) say(qText, $("question-speak"));
  });

  function renderQuiz() {
    if (!state) return;
    text("practice-book-pill", state.book.title);
    const q = state.quiz;
    const pending = state.pending;
    const navBadge = $("nav-practice-badge");
    if (q && !q.gradeId) {
      navBadge.hidden = false;
      navBadge.textContent = q.sheet.index + 1 + "/" + q.sheet.total;
    } else if (state.available) {
      navBadge.hidden = false;
      navBadge.textContent = "新题";
    } else if (q?.gradeId && !q.detached) {
      navBadge.hidden = false;
      navBadge.textContent = "批改";
    } else {
      navBadge.hidden = true;
    }

    const key = q && !q.gradeId ? q.id + ":" + q.revision : "";
    if (key !== displayedKey && dirty && displayedQuiz) {
      $("stale").hidden = false;
      return;
    }
    $("stale").hidden = true;

    if (q && !q.gradeId) {
      $("quiz-idle").hidden = true;
      $("practice-recent").hidden = true;
      $("quiz-live").hidden = false;
      if (key === displayedKey) return;
      displayedKey = key;
      displayedQuiz = q;

      const s = q.sheet;
      const last = s.index + 1 === s.total;
      text("quiz-ref", "题单 #" + q.id);
      const kindLabel = s.whole ? "整组作答" : q.question?.kind || "练习题";
      text("question-kind", kindLabel);
      text("question-title", s.whole ? "整组作答" : "第 " + (s.index + 1) + " / " + s.total + " 题");
      const promptText = q.wholeQuiz ?? q.question?.text ?? "";
      text("question", promptText);
      const hasEnglish = /[A-Za-z]{2,}/.test(promptText) && !s.whole;
      $("question-speak").hidden = !hasEnglish;

      const hintText = q.question?.hint ?? "";
      text("hint", hintText ? "提示：" + hintText : "");
      $("hint").hidden = !hintText;

      const prior = s.answers[s.index];
      $("prior-banner").hidden = !prior;
      text("prior-answer", prior ? "原答案：" + prior + "（重新提交会覆盖）" : "");
      $("fill-prior").hidden = !prior || prior === "（跳过）";

      $("qbar").style.width = (100 * s.index) / Math.max(1, s.total) + "%";
      $("steps").replaceChildren(
        ...Array.from({ length: s.total }, (_, i) => {
          const ans = s.answers[i];
          const isCurrent = i === s.index;
          const isSkipped = i < s.index && ans === "（跳过）";
          const isDone = i < s.index && !isSkipped;
          const label = isDone ? "✓" : isSkipped ? "–" : String(i + 1);
          const cls = isCurrent ? "now" : isDone ? "answered" : isSkipped ? "skipped" : "";
          const el = node("span", label, cls);
          el.title = "第 " + (i + 1) + " 题" + (isDone ? "（已答）" : isSkipped ? "（已跳过）" : isCurrent ? "（当前）" : "");
          return el;
        }),
      );

      text("shortcut-hint", s.whole ? "Cmd/Ctrl+Enter 提交整组答案" : "Enter 提交 · Shift+Enter 换行");
      text("quiz-answer", last ? "保存并交卷" : "保存并下一题");
      text("quiz-skip", last ? "跳过并交卷" : "跳过");
      $("quiz-back").disabled = s.index === 0;

      const answeredCount = s.index;
      $("answers-wrap").hidden = answeredCount === 0;
      const answeredQs = q.answeredQuestions || [];
      $("answers").replaceChildren(
        ...s.answers.slice(0, answeredCount).map((val, i) => {
          const item = node("div", undefined, "answered-item");
          const meta = answeredQs[i];
          const left = meta
            ? meta.number + ". [" + meta.kind + "] " + meta.text
            : "第 " + (i + 1) + " 题";
          item.append(node("span", left, "muted"), node("strong", val));
          return item;
        }),
      );

      $("answer").value = "";
      if (!$("practice").hidden) setTimeout(() => $("answer").focus(), 20);
      return;
    }

    displayedQuiz = null;
    displayedKey = "";
    $("quiz-idle").hidden = false;
    $("quiz-live").hidden = true;
    $("quiz-open").hidden = !state.available;
    $("view-feedback").hidden = !state.feedback.length;
    $("quiz-detach").hidden = !q?.gradeId || q.detached;

    const busy =
      Boolean(q?.gradeId) ||
      Boolean(pending && ["pending", "running", "waiting", "unknown"].includes(pending.status));
    $("quiz-start").hidden = Boolean(state.available || busy);
    $("queue-preview").hidden = Boolean(state.available || busy);
    $("quiz-busy-bar").hidden = !(
      q?.gradeId ||
      (pending && ["pending", "running"].includes(pending.status))
    );

    const showGradingPreview = Boolean(q?.gradeId && q.sheet?.answers?.length);
    $("grading-preview").hidden = !showGradingPreview;
    if (showGradingPreview) {
      text(
        "grading-answers",
        q.sheet.answers.map((a, i) => i + 1 + ". " + a).join("\n"),
      );
    }

    if (q?.gradeId) {
      text("quiz-state-badge", q.detached ? "后台批改中" : "正在批改");
      $("quiz-state-badge").className = "pill accent";
      text("quiz-task-meta", "任务 #" + q.gradeId);
      text("quiz-title", q.detached ? "批改在后台进行中" : "教练正在批改你的答卷…");
      text(
        "quiz-text",
        q.detached
          ? "你可以继续浏览词库或设置；批改完成后会自动记录到「学习进度」。"
          : "已安全交卷，系统保证每个词只记分一次。结果完成后会自动更新。",
      );
    } else if (state.available) {
      text("quiz-state-badge", "题单就绪");
      $("quiz-state-badge").className = "pill success";
      text("quiz-task-meta", "任务 #" + state.available.job_id);
      text("quiz-title", "新题单已准备好");
      text("quiz-text", "打开后即可逐题作答；中途刷新或关闭标签页也不会丢失当前进度。");
    } else if (busy && pending) {
      const waitApproval = pending.status === "waiting";
      const unknown = pending.status === "unknown";
      text("quiz-state-badge", waitApproval ? "等待审批" : unknown ? "待核对" : "出题中");
      $("quiz-state-badge").className = waitApproval || unknown ? "pill gold" : "pill accent";
      text("quiz-task-meta", "任务 #" + pending.id + " · " + pending.status);
      text(
        "quiz-title",
        waitApproval ? "任务正在等待 TUI 审批" : unknown ? "任务结果待核对" : "单词教练正在为你出题…",
      );
      text(
        "quiz-text",
        waitApproval
          ? "请在青鸟 TUI 中输入 /aoa:alwayson inbox 核对并审批任务 #" + pending.id + "。"
          : unknown
            ? "请在青鸟 TUI 中用 /aoa:alwayson inbox " + pending.id + " 核对任务状态。"
            : "已根据到期词和今日新词额度排队出题，准备好后页面会自动更新。",
      );
    } else {
      const latest = state.feedback[0];
      text("quiz-state-badge", "准备就绪");
      $("quiz-state-badge").className = "pill accent";
      text("quiz-task-meta", "");
      text("quiz-title", latest ? "准备开始下一轮练习？" : "准备好了吗？");
      const batch = Math.min(5, state.book.due + state.book.available);
      text("queue-due", state.book.due + " 词");
      text("queue-new", state.book.available + " 词");
      text("queue-batch", batch ? batch + " 题" : "今日已完成");
      text(
        "quiz-text",
        (batch
          ? "本轮将优先复习到期词，并补充今日新词。"
          : "当前暂无到期词且今日新词额度已满，可以在词库中自由复习或稍后再来。") +
          (pending && ["failed", "denied"].includes(pending.status) ? "（上一次任务未完成）" : ""),
      );
    }

    const latestFeedback = state.feedback[0];
    const showRecent = Boolean(!busy && !state.available && latestFeedback);
    $("practice-recent").hidden = !showRecent;
    if (showRecent) {
      const headline = String(latestFeedback.body).split("\n")[0];
      text("recent-score-title", "#" + latestFeedback.id + " · " + headline);
      text("recent-time", formatDate(latestFeedback.created));
      $("recent-marks").replaceChildren(
        ...latestFeedback.marks.map((m) =>
          node("span", m.word + (m.correct ? " ✓" : " ✗"), "mark-chip " + (m.correct ? "ok" : "miss")),
        ),
      );
      text("recent-body", latestFeedback.body);
    }
  }

  // ==================== PROGRESS VIEW ====================
  function renderStageChart(words) {
    const buckets = [
      { label: "未学", count: 0, cls: "fresh" },
      { label: "0 轮", count: 0, cls: "" },
      { label: "1 轮", count: 0, cls: "" },
      { label: "2 轮", count: 0, cls: "" },
      { label: "3 轮", count: 0, cls: "" },
      { label: "4 轮", count: 0, cls: "" },
      { label: "掌握", count: 0, cls: "mastered" },
    ];
    for (const w of words) {
      if (w.fresh) buckets[0].count++;
      else if (w.mastered || w.stage >= 5) buckets[6].count++;
      else buckets[Math.max(0, Math.min(4, w.stage)) + 1].count++;
    }
    const max = Math.max(1, ...buckets.map((b) => b.count));
    $("stage-chart").replaceChildren(
      ...buckets.map((b) => {
        const col = node("div", undefined, "stage-bar-col");
        const track = node("div", undefined, "stage-bar-track");
        const fill = node("div", undefined, "stage-bar-fill " + b.cls);
        fill.style.height = b.count ? Math.max(8, Math.round((b.count / max) * 100)) + "%" : "0%";
        fill.title = b.label + "：" + b.count + " 词";
        track.append(fill);
        col.append(
          node("span", b.count, "stage-bar-count"),
          track,
          node("span", b.label, "stage-bar-label"),
        );
        return col;
      }),
    );
  }

  function mistakeCard(w) {
    const row = node("div", undefined, "mistake-card");
    const info = node("div", undefined, "grow");
    info.append(node("h3", w.word), node("p", w.last_mistake, "small muted pre"));
    const speakBtn = btn("🔊", () => say(w.word, speakBtn), "btn sm speak-btn");
    speakBtn.title = "朗读 " + w.word;
    row.append(info, speakBtn);
    return row;
  }

  function renderProgress() {
    if (!state) return;
    const b = state.book;
    const key = JSON.stringify([
      renderedBookKey,
      b.percent,
      b.used,
      b.due,
      state.feedback,
      state.mistakes,
      state.memory,
      state.settings.review,
      state.trials,
    ]);
    if (key === renderedProgressKey) return;
    renderedProgressKey = key;

    text("ladder", state.ladder);
    text("percent", b.percent + "%");
    text("donut-percent", b.percent + "%");
    text("donut-steps", b.steps + " / " + b.goal + " 轮");

    const circumference = 2 * Math.PI * 52;
    const offset = circumference * (1 - Math.max(0, Math.min(100, b.percent)) / 100);
    $("mastery-ring").style.strokeDasharray = circumference.toFixed(2);
    $("mastery-ring").style.strokeDashoffset = offset.toFixed(2);

    const miniStats = [
      ["已掌握", b.learned],
      ["学习中", b.active],
      ["今日待复习", b.due],
      ["未学新词", b.fresh],
    ];
    $("progress-summary").replaceChildren(
      ...miniStats.map(([label, val]) => {
        const box = node("div", undefined, "mini-stat");
        box.append(node("span", label, "muted"), node("strong", val));
        return box;
      }),
    );

    text(
      "next-review",
      "下次定时检查：" +
        (state.settings.review.paused
          ? "已暂停"
          : state.settings.review.due !== null
            ? formatDate(state.settings.review.due) + "（" + formatRelative(state.settings.review.due) + "）"
            : "未设置"),
    );

    renderStageChart(b.words);

    // Quota & Memory
    const pctQuota = b.limit ? Math.min(100, Math.round((b.used / b.limit) * 100)) : 100;
    text("today-quota-badge", b.used + " / " + b.limit);
    $("today-quota-bar").style.width = pctQuota + "%";
    text(
      "today-summary",
      "全部词库今日已学 " +
        b.used +
        " / " +
        b.limit +
        "，还可学 " +
        Math.max(0, b.limit - b.used) +
        " 个。首次判分计入（答错也算），本地零点重置。",
    );

    const { inside, outside } = state.memory.today;
    const todayWrap = $("today-words");
    const todayNodes = [];
    const buildTagGroup = (label, list, cls) => {
      const group = node("div", undefined, "stack-sm");
      group.append(node("span", label + " · " + list.length + " 词", "small muted"));
      if (list.length) {
        const tags = node("div", undefined, "word-tags");
        tags.append(...list.map((w) => node("span", w, "word-tag " + cls)));
        group.append(tags);
      } else {
        group.append(node("span", "今日暂无", "small muted"));
      }
      return group;
    };
    todayNodes.push(buildTagGroup("本册内", inside, ""));
    if (outside.length) todayNodes.push(buildTagGroup("本册外", outside, "outside"));
    todayWrap.replaceChildren(...todayNodes);

    const { name, ...traits } = state.memory.notes;
    const traitEntries = Object.entries(traits);
    const makeMemoryBox = (label, val) => {
      const box = node("dl", undefined, "memory-box");
      box.append(node("dt", label), node("dd", val));
      return box;
    };
    $("memory-notes").replaceChildren(
      makeMemoryBox("青鸟称呼", name ?? "未设置"),
      ...(traitEntries.length
        ? traitEntries.map(([k, v]) => makeMemoryBox(k, v))
        : [makeMemoryBox("Words 学习偏好", "暂无记录（可在设置中添加）")]),
    );

    // Trials (if any)
    const trials = state.trials || [];
    $("trials-section").hidden = !trials.length;
    $("trials-list").replaceChildren(
      ...trials.map((t) => {
        const card = node("div", undefined, "trial-card");
        const left = node("div");
        left.append(
          node("strong", t.word + " · " + t.kind),
          node(
            "div",
            t.sense + (t.blocked ? "（受限：" + t.blocked + "）" : " · 有效期至 " + formatDate(t.expires)),
            "small muted",
          ),
        );
        card.append(left, node("span", t.blocked ? "已暂停/受限" : t.state, t.blocked ? "pill gold" : "pill accent"));
        return card;
      }),
    );

    // Feedback history
    text("feedback-count", state.feedback.length + " 次");
    const openIds = new Set(
      Array.from($("feedback").querySelectorAll("details[open]")).map((el) => el.dataset.id),
    );
    $("feedback").replaceChildren(
      ...(state.feedback.length
        ? state.feedback.map((f, i) => {
            const d = node("details");
            d.dataset.id = String(f.id);
            d.open = openIds.has(d.dataset.id) || (!openIds.size && i === 0);

            const sum = node("summary");
            const firstLine = String(f.body).split("\n")[0];
            const left = node("div", undefined, "row");
            left.append(node("span", "#" + f.id, "pill accent mono"), node("span", firstLine));
            sum.append(left, node("span", formatDate(f.created), "small muted tabular"));

            const panel = node("div", undefined, "feedback-panel");
            if (f.marks.length) {
              const chips = node("div", undefined, "mark-chips");
              chips.append(
                ...f.marks.map((m) =>
                  node("span", m.word + (m.correct ? " ✓" : " ✗"), "mark-chip " + (m.correct ? "ok" : "miss")),
                ),
              );
              panel.append(chips);
            }
            panel.append(node("div", f.body, "feedback-body pre"));

            const compare = node("div", undefined, "qa-compare");
            const qBox = node("div", undefined, "qa-box");
            qBox.append(node("h4", "原题"), node("div", f.quiz ?? "—", "pre muted"));
            const aBox = node("div", undefined, "qa-box");
            aBox.append(node("h4", "我的作答"), node("div", f.answer ?? "—", "pre"));
            compare.append(qBox, aBox);
            panel.append(compare);

            d.append(sum, panel);
            return d;
          })
        : [node("p", "尚无批改记录。完成一轮练习后会在这里呈现逐题反馈。", "muted small")]),
    );

    // Mistakes
    text("mistake-badge", state.mistakes.length);
    $("mistakes").replaceChildren(
      ...(state.mistakes.length
        ? state.mistakes.map(mistakeCard)
        : [node("p", "暂无错词记录，继续保持！", "muted small")]),
    );
    const bookMistakes = b.words.filter((w) => w.last_mistake);
    text("book-mistake-count", "本册全部错词 · " + bookMistakes.length + " 词");
    $("book-mistake-list").replaceChildren(
      ...(bookMistakes.length
        ? bookMistakes.map(mistakeCard)
        : [node("p", "本册暂无错误记录。", "muted small")]),
    );

    // Upcoming reviews
    const now = Date.now();
    const reviewing = b.words
      .filter((w) => !w.fresh && !w.mastered)
      .sort((a, c) => a.due - c.due)
      .slice(0, 12);
    $("reviews").replaceChildren(
      ...(reviewing.length
        ? reviewing.map((w) => {
            const row = node("div", undefined, "review-row");
            const left = node("div");
            left.append(
              node("strong", w.word),
              node("div", "第 " + w.stage + " 轮 · " + formatDate(w.due), "small muted tabular"),
            );
            const dueNow = w.due <= now;
            row.append(left, node("span", formatRelative(w.due, now), dueNow ? "pill gold" : "pill subtle"));
            return row;
          })
        : [node("p", "尚无复习安排，完成首次练习后将自动生成。", "muted small")]),
    );
  }

  // ==================== SETTINGS VIEW ====================
  document.querySelectorAll("[data-setting]").forEach((el) => {
    el.addEventListener("click", () => runAction(el.dataset.setting, "settings", {}, [el]));
  });
  $("review-toggle").addEventListener("click", () => {
    if (state) {
      runAction(state.settings.review.paused ? "review-resume" : "review-pause", "settings", {}, [
        $("review-toggle"),
      ]);
    }
  });
  $("chat-toggle").addEventListener("click", () => {
    if (state) {
      runAction(state.settings.chat.paused ? "chat-resume" : "chat-pause", "settings", {}, [$("chat-toggle")]);
    }
  });

  $("chat-minutes").addEventListener("input", () => {
    intervalDirty = true;
  });
  document.querySelectorAll("#interval-presets [data-minutes]").forEach((el) => {
    el.addEventListener("click", async () => {
      const minutes = Number(el.dataset.minutes);
      if (await runAction("chat-interval", "settings", { minutes }, [el])) {
        intervalDirty = false;
        renderSettings();
      }
    });
  });
  $("interval-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const minutes = $("chat-minutes").valueAsNumber;
    if (await runAction("chat-interval", "settings", { minutes })) {
      intervalDirty = false;
      renderSettings();
    }
  });
  $("chat-default").addEventListener("click", async () => {
    if (await runAction("chat-default", "settings", {}, [$("chat-default")])) {
      intervalDirty = false;
      renderSettings();
    }
  });

  // Preferences form
  document.querySelectorAll("#pref-presets [data-pref-key]").forEach((el) => {
    el.addEventListener("click", () => {
      $("pref-key").value = el.dataset.prefKey;
      $("pref-value").placeholder = el.dataset.prefPh || "填写偏好内容";
      const existing = state?.memory?.notes?.[el.dataset.prefKey];
      if (existing) $("pref-value").value = existing;
      $("pref-value").focus();
    });
  });
  $("pref-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const ok = await runAction(
      "save-preference",
      "preferences",
      {
        key: $("pref-key").value,
        value: $("pref-value").value,
      },
      [$("pref-submit")],
    );
    if (ok) e.target.reset();
  });

  function renderSettings() {
    if (!state) return;
    const { review, chat, unit } = state.settings;
    text("timer-mode", unit === "day" ? "日常模式 · 按天" : "演示模式 · 按分钟");
    text(
      "review-frequency",
      review.interval === null
        ? "未启动"
        : review.interval === 86400000
          ? "每天 19:00 自动检查"
          : intervalText(review.interval),
    );
    text("review-status", review.paused ? "已暂停" : "运行中");
    $("review-status").className = review.paused ? "pill gold" : "pill success";
    text("review-due", timerDue(review));
    text("review-toggle", review.paused ? "恢复定时复习" : "暂停定时复习");

    const unitLabel = unit === "day" ? "天" : "分钟";
    $("settings-ladder-steps").replaceChildren(
      ...[1, 2, 4, 7, 15].map((n, i) => node("span", "第 " + i + " 轮 → " + n + " " + unitLabel, "ladder-step")),
    );
    text("settings-ladder", state.ladder);
    text("review-plan", "当前到期 " + state.book.due + " 词 · 今日可补新词 " + state.book.available + " 个");

    text("chat-frequency", intervalText(chat.interval));
    text("chat-status", chat.paused ? "已暂停" : "运行中");
    $("chat-status").className = chat.paused ? "pill gold" : "pill success";
    text("chat-due", timerDue(chat));
    text("chat-toggle", chat.paused ? "恢复主动闲聊" : "暂停主动闲聊");
    $("chat-now").disabled = chat.paused;
    text(
      "chat-rule",
      chat.policy === "strict"
        ? "严格模式：Outbox 存在任何未读输出时跳过本次闲聊。"
        : "宽松模式：仅有未读练习题时仍可主动闲聊，其他未读输出跳过。",
    );
    for (const policy of ["strict", "relaxed"]) {
      $("chat-" + policy).setAttribute("aria-pressed", String(policy === chat.policy));
    }
    const mins = chat.interval / 60000;
    text(
      "chat-interval-status",
      (chat.custom ? "自定义" : "默认") + " · " + intervalText(chat.interval) + "（修改频率不会自动恢复已暂停的计划）",
    );
    document.querySelectorAll("#interval-presets [data-minutes]").forEach((el) => {
      el.setAttribute("aria-pressed", String(Number(el.dataset.minutes) === mins));
    });
    if (!intervalDirty) $("chat-minutes").value = mins;

    // Words Preferences list
    const { name: _coreName, ...traits } = state.memory.notes;
    const entries = Object.entries(traits);
    $("prefs-list").replaceChildren(
      ...(entries.length
        ? entries.map(([k, v]) => {
            const row = node("div", undefined, "pref-item");
            const left = node("div", undefined, "grow");
            left.append(node("strong", k, "mono"), node("div", v, "small muted pre"));
            const acts = node("div", undefined, "row");
            acts.append(
              btn(
                "编辑",
                () => {
                  $("pref-key").value = k;
                  $("pref-value").value = v;
                  $("pref-value").focus();
                },
                "btn sm",
              ),
              btn(
                "删除",
                async () => {
                  const ok = await confirmModal({
                    title: "删除学习偏好",
                    body: "确认删除学习偏好「" + k + "」？",
                    confirmLabel: "确认删除",
                    tone: "danger",
                  });
                  if (ok) runAction("delete-preference", k);
                },
                "btn sm danger",
              ),
            );
            row.append(left, acts);
            return row;
          })
        : [node("p", "尚未设置 Words 学习偏好。点击下方快捷标签即可快速添加。", "small muted")]),
    );

    // Rules
    const rules = state.rules || { allow: [], ask: [], deny: [] };
    const cols = [
      ["放行 allow", rules.allow, "pill success"],
      ["需审批 ask", rules.ask, "pill gold"],
      ["禁用 deny", rules.deny, "pill subtle"],
    ];
    $("rules-grid").replaceChildren(
      ...cols.map(([title, list, pillCls]) => {
        const col = node("div", undefined, "rule-col");
        col.append(node("span", title, pillCls));
        col.append(node("div", list.length ? list.join(" · ") : "无", "mono small muted pre"));
        return col;
      }),
    );
  }

  // ==================== MASTER RENDER ====================
  function render(s) {
    if (!state) {
      const saved = sessionStorage.getItem(sectionKey);
      tab(saved || (s.quiz || s.available ? "practice" : "library"));
    }
    state = s;
    const b = s.book;

    text("go-practice", s.quiz ? "继续练习 →" : s.available ? "打开题单 →" : "开始练习 →");
    text("book-title", b.title);
    const isDemoBook = b.title.includes("演示");
    text("book-edition", isDemoBook ? "课堂演示词表" : "当前词表");
    text("book-unit-badge", s.settings.unit === "day" ? "日常模式 · 按天" : "演示模式 · 按分钟");
    text(
      "book-caption",
      "共 " + b.total + " 个单词 · 待复习 " + b.due + " 词 · 今日还可学 " + b.available + " 个新词",
    );

    text("due", b.due);
    text("daily", b.used + " / " + b.limit);
    const quotaPct = b.limit ? Math.min(100, Math.round((b.used / b.limit) * 100)) : 100;
    $("daily-bar").style.width = quotaPct + "%";
    text("learned", b.learned + " / " + b.total);
    text("learned-sub", "整体轮次进度 " + b.percent + "%");
    const bookMistakeCount = b.words.filter((w) => w.last_mistake).length;
    text("active-mistakes", b.active + " / " + bookMistakeCount);
    text("mistakes-sub", bookMistakeCount ? bookMistakeCount + " 个错词可筛选" : "本册暂无错词");

    renderBookChoices(b);
    renderDeletionsAndApprovals(s);

    const bookKey = JSON.stringify([
      b.revision,
      b.due,
      b.words.map((w) => [w.stage, w.due, w.mastered, w.last_mistake]),
    ]);
    if (renderedBookKey !== bookKey) {
      renderedBookKey = bookKey;
      renderWords();
    }

    renderQuiz();
    renderProgress();
    renderSettings();
  }

  aoa.watch(render);
})();
