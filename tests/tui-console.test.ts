import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import main from "../extensions/main.ts";
import { openDb } from "../runtime/db.ts";
import { installGoals } from "../core/goals.ts";
import { renderCard, type Palette } from "../channels/tui/cards.ts";
import {
  consoleSnapshot,
  renderConsoleDashboard,
  renderConsoleFooter,
  renderConsoleHeader,
} from "../channels/tui/console.ts";
import { buildInspectorTab, openInspector, renderInspector } from "../channels/tui/inspector.ts";
import {
  appHubCard,
  appStatsCard,
  approvalsCard,
  callAuditCard,
  extractMission,
  extractRelationship,
  formatGoalsCard,
  hostPermissionsCard,
  identityCard,
  inboxListCard,
  memoryCard,
  newsOutboxCard,
} from "../channels/tui/views.ts";

const darkTheme: Palette = {
  appearance: "dark",
  style: (text) => text,
  bold: (text) => text,
};

const lightTheme: Palette = {
  appearance: "light",
  style: (text) => text,
  bold: (text) => text,
};

const baseCommands = new Set([
  "identity",
  "agent",
  "heartbeat",
  "thread",
  "inbox",
  "outbox",
  "timer",
  "memory",
  "goals",
  "permissions",
  "approvals",
  "app",
]);

test("控制台三段布局清晰呈现本体身份、四大基石、五大机制与应用入口（明暗主题与全宽屏）", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "00000000-0000-4000-8000-000000000001");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 123, '待命', '', ?, 42, ?)").run(now, now - 65_000);
  db.prepare("INSERT INTO goals(parent,objective,state,reason) VALUES (NULL,'持续研究 AI','active','长期目标')").run();
  db.prepare("INSERT INTO goal_grants(goal,expires,calls,app,action,scope) VALUES (1,?,5,'news','research','hn#1')").run(
    now + 86_400_000,
  );

  const snapshot = consoleSnapshot(
    db,
    {
      identity: "青鸟",
      agentId: "00000000-0000-4000-8000-000000000001",
      identityVersion: "abcdef123456",
      nickname: "爸爸",
      session: "1 · 日常对话",
      input: "聊天",
      model: "deepseek/deepseek-flash:high",
      pillars: {
        model: "deepseek/deepseek-flash:high",
        prompt: "身份 vabcdef12",
        context: "1 · 日常对话",
        tools: "无工具",
      },
      apps: [],
      telegram: "Telegram 收件与回执已开启",
      commands: baseCommands,
    },
    now,
  );
  assert.equal(snapshot.activeGrants, 1);

  for (const theme of [darkTheme, lightTheme]) {
    for (const width of [36, 64, 80, 110, 140, 160, 180]) {
      const header = renderConsoleHeader(snapshot, theme, width);
      const dashboard = renderConsoleDashboard(snapshot, theme, width, 32);
      const compactDash = renderConsoleDashboard(snapshot, theme, width, 18);
      const footer = renderConsoleFooter(snapshot, theme, width);
      const all = [...header, ...dashboard, ...compactDash, ...footer];
      assert.ok(all.every((line) => visibleWidth(line) <= width), `width ${width} overflow`);
      assert.ok(dashboard.length <= 10, `width ${width} dashboard too tall (${dashboard.length})`);
      assert.ok(compactDash.length <= 7, `width ${width} compact too tall (${compactDash.length})`);
      assert.match(header.join(" "), /青鸟.*心跳.*运行.*长期目标/);
      // Slim footer: no redundant heartbeat/model/app command clutter
      assert.match(footer.join(" "), /输入 → 聊天.*会话 1 · 日常对话/);
      assert.doesNotMatch(footer.join(" "), /♥|♡|主模型|\/aoa:goals|\/aoa:agent|\/aoa:app/);
      if (width >= 110) {
        const panel = dashboard.join("\n");
        assert.match(panel, /智能体层 · 四大基石.*\/aoa:agent · last/);
        assert.match(panel, /Model deepseek-flash:high.*Prompt 身份 vabcdef12.*Context 1 · 日常对话.*Tools 无工具/);
        assert.match(panel, /Always-On 闭环 · 五大机制.*F2 详查/);
        assert.match(panel, /Timer 空闲\s+─▶\s+Inbox 空闲\s+─▶\s+Outbox 0 项未读/);
        for (const mech of ["Inbox", "Timer", "Memory", "Permissions", "Outbox"]) {
          assert.ok(panel.includes(mech), `missing ${mech}`);
        }
        // Quiet-idle: no inline command spam when idle
        assert.doesNotMatch(panel, /\/aoa:timer|\/aoa:memory|\/aoa:permissions|\/aoa:outbox list|\/aoa:approvals/);
        assert.match(panel, /应用与渠道 · Telegram 收件与回执已开启/);
        assert.match(panel, /纯本体模式/);
        assert.doesNotMatch(panel, /Words|单词|教练|复习|enqueue_task/);
      }
    }
  }
});

test("控制台应用行垂直列对齐与动静层级（未读/待审批按需亮起）", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "33333333-3333-4333-8333-333333333333");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 123, '待命', '', ?, 3, ?)").run(now, now - 192_000);
  db.prepare("INSERT INTO notes(app,key,value,updated) VALUES ('core','name','爸爸',?),('core','likes','AI',?)").run(
    now,
    now,
  );
  db.prepare("INSERT INTO inbox(id,app,kind,payload,status,created,updated) VALUES (328,'words','quiz','{}','done',?,?)").run(
    now - 5000,
    now - 4000,
  );
  db.prepare("INSERT INTO inbox(id,app,kind,payload,status,created,updated) VALUES (329,'news','news','{}','done',?,?)").run(
    now - 3000,
    now - 2000,
  );
  for (let i = 0; i < 5; i++) {
    db.prepare("INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES ('news',329,'news','简报','unread',?)").run(
      now - i,
    );
  }

  const snapshot = consoleSnapshot(
    db,
    {
      identity: "青鸟",
      agentId: "33333333-3333-4333-8333-333333333333",
      identityVersion: "84e3d0671234",
      relationship: "爸爸的孩子",
      mission: "陪伴爸爸和家人学习与探索",
      session: "1 · 日常对话",
      input: "聊天",
      model: "deepseek/deepseek-flash:high",
      pillars: {
        model: "deepseek/deepseek-flash:high",
        prompt: "身份 v84e3d06",
        context: "1 · 日常对话",
        tools: "enqueue_task",
      },
      agents: [
        { id: "main", kind: "main", role: "Main Agent", title: "主智能体 · 青鸟", model: "deepseek/deepseek-flash:high", tools: "enqueue_task", hasLastPrompt: true },
        { id: "worker", kind: "sub", app: "words", role: "Quizzer / Grader / Smalltalker", title: "单词教练", model: "deepseek/deepseek-flash:low", tools: "mark_word", hasLastPrompt: true },
        { id: "researcher", kind: "sub", app: "news", role: "Researcher / Writer", title: "调研与撰写助手", model: "deepseek/deepseek-flash:high", tools: "无（受限 JSON）", hasLastPrompt: false },
      ],
      apps: [
        {
          id: "words",
          summary: { text: "504 词 · 484 到期 · 500 已掌握", timers: { active: 1, paused: 0 } },
          actions: ["/aoa:words"],
          web: "/aoa:words open",
        },
        {
          id: "news",
          summary: { text: "0 项调研中 · 1 份未读 · 6 个兴趣 · 1 时段运行", timers: { active: 1, paused: 0 } },
          actions: ["/aoa:news"],
          web: "/aoa:news open",
        },
      ],
      telegram: "Telegram 收件与回执已开启",
      commands: baseCommands,
    },
    now,
  );

  const lines = renderConsoleDashboard(snapshot, darkTheme, 140, 36);
  assert.ok(lines.length <= 10, `expected <= 10 lines, got ${lines.length}`);
  assert.ok(lines.every((l) => visibleWidth(l) <= 140));
  const panel = lines.join("\n");
  // Flow arrows & actionable unread hint without idle command spam
  assert.match(panel, /Timer 2 运行\s+─▶\s+Inbox 空闲\s+─▶\s+Outbox ● 5 项未读.*\/aoa:outbox list/);
  assert.match(panel, /Memory 2 条笔记\s+·\s+Permissions 0 待审批\s+·\s+最近 #329 news 已完成/);
  assert.doesNotMatch(panel, /\/aoa:timer|\/aoa:memory|\/aoa:permissions|\/aoa:approvals|\/aoa:inbox 329/);
  // No duplicate /aoa:agent last on 子 line
  const subLine = lines.find((l) => l.includes("worker"))!;
  assert.doesNotMatch(subLine, /\/aoa:agent last/);
  assert.match(subLine, /已记录 Prompt: main · worker/);

  // Exact vertical column alignment of #328/#329 badges and /aoa:<app> open actions
  const wordsLine = lines.find((l) => l.includes("● words"))!;
  const newsLine = lines.find((l) => l.includes("● news"))!;
  const colOf = (line: string, token: string) => visibleWidth(line.slice(0, line.indexOf(token)));
  assert.equal(colOf(wordsLine, "#328 已完成"), colOf(newsLine, "#329 已完成"));
  assert.equal(colOf(wordsLine, "/aoa:words open"), colOf(newsLine, "/aoa:news open"));
});

test("结构化视图卡片渲染：身份、目标、调用回查、应用总览、权限与记忆", () => {
  const doc = `# 青鸟\n\n## 使命\n陪伴家人和学习伙伴。\n\n## 原则\n- 诚实说明依据。\n- 不越权行动。\n\n## 称呼与约定\n默认用「你」。`;
  const idCard = identityCard({
    identity: {
      agentId: "11111111-1111-4111-8111-111111111111",
      registeredAt: Date.UTC(2026, 11, 20),
      origin: "created",
      name: "青鸟",
      version: "1234567890ab",
      document: doc,
    },
    lastBeat: "2026/12/21 10:00:00",
    goals: "长期目标 1 · 自主试验 0 · 暂停 0 · 待采纳 0",
    nickname: "小明",
    activeGrants: 2,
  });
  const renderedId = renderCard(idCard, darkTheme, 100, true).join("\n");
  assert.match(renderedId, /本体身份 · 青鸟.*v1234567890ab/);
  assert.match(renderedId, /11111111-1111-4111-8111-111111111111/);
  assert.match(renderedId, /有效授权 2 项/);
  assert.match(renderedId, /使命.*陪伴家人和学习伙伴/);
  assert.match(renderedId, /原则.*诚实说明依据/);

  const goalsList = formatGoalsCard(
    [
      "长期目标 1 · 自主试验 1 · 暂停 0 · 待采纳 0",
      "G1 · 进行中 · 长期目标 · 学好英语",
      "G2 · 待采纳 · 内部试验 · 父目标 G1 · E1 · 减少例句提示",
      "/aoa:goals new 目标 · /aoa:goals G1",
    ].join("\n"),
    "",
  );
  const renderedGoals = renderCard(goalsList, darkTheme, 100).join("\n");
  assert.match(renderedGoals, /长期目标与授权/);
  assert.match(renderedGoals, /G1.*学好英语/);
  assert.match(renderedGoals, /└ G2.*减少例句提示/);

  const audit = callAuditCard(
    "42",
    [
      "#42 · news · done · 1 次",
      "Outbox · news unread",
      "调用 7 · main · deepseek/deepseek-flash:high · 完成 · 2026/12/21 12:00:00",
      "系统提示词 abcd1234 · 身份 1234567890ab",
      "上下文 会话 1 · 输入 2",
      "工具 无",
    ].join("\n"),
  );
  const renderedAudit = renderCard(audit, darkTheme, 100).join("\n");
  assert.match(renderedAudit, /调用回查 · 42.*实际四大基石/);
  assert.match(renderedAudit, /Prompt.*系统提示词 abcd1234/);
  assert.match(renderedAudit, /Context.*上下文 会话 1/);
  assert.match(renderedAudit, /Tools.*工具 无/);

  const inbox = inboxListCard([
    { id: 5, kind: "news", source: "command", status: "running", attempts: 1, error: null },
  ]);
  assert.match(renderCard(inbox, darkTheme, 100).join("\n"), /Inbox · 任务追踪.*#5.*执行中/s);

  const hub = appHubCard({
    agentName: "青鸟",
    telegram: "Telegram 已关闭",
    entries: [
      { id: "words", available: false, active: false },
      { id: "hello", available: true, active: true },
    ],
    views: new Map([["hello", { id: "hello", summary: "问候服务", actions: ["/aoa:hello"] }]]),
  });
  const renderedHub = renderCard(hub, darkTheme, 100).join("\n");
  assert.match(renderedHub, /应用与渠道总览.*1\/2 已启用/);
  assert.match(renderedHub, /Words.*不可用 · 未安装/);
  assert.match(renderedHub, /Hello.*已安装 · 已启用/);
  const unconfiguredHub = appHubCard({
    agentName: "青鸟",
    telegram: "Telegram 未配置",
    entries: [],
    views: new Map(),
  });
  assert.equal(unconfiguredHub.rows.find((row) => row.label === "渠道")?.tone, "muted");

  const perms = hostPermissionsCard({
    mainTools: "主 Agent 无工具。应用工具已停用，原审批保留。",
    waitingCount: 1,
  });
  assert.match(renderCard(perms, darkTheme, 90).join("\n"), /主 Agent 无工具.*1 项待审批/s);

  const approvals = approvalsCard([
    {
      id: 9,
      app: "custom",
      kind: "action",
      pending_action: JSON.stringify({ tool: "send_note", input: { to: "demo" } }),
    },
  ]);
  assert.match(renderCard(approvals, darkTheme, 100).join("\n"), /Permissions · 待审批操作.*#9.*\[custom\] send_note/s);

  const stats = appStatsCard("news", "0 项调研中 · 1 份未读\n2 个兴趣", true);
  assert.match(renderCard(stats, darkTheme, 100).join("\n"), /News · 状态概览.*0 项调研中.*\/aoa:news open/s);

  const newsCard = newsOutboxCard("News · 简报通知 · 输出 #3", "标题\n要点一\n要点二\n要点三\n要点四\n要点五", true);
  assert.match(renderCard(newsCard, darkTheme, 100).join("\n"), /News · 简报通知.*\/aoa:news open/s);

  const mem = memoryCard({ name: "小明", likes: "天文" }, [{ label: "words.likes", text: "恐龙" }]);
  const renderedMem = renderCard(mem, lightTheme, 90).join("\n");
  assert.match(renderedMem, /本体长期记忆.*天文/s);
  assert.match(renderedMem, /应用偏好.*words\.likes.*恐龙/s);

  // Dynamic relationship extraction (private vs template vs minimal — zero hardcoding)
  assert.equal(
    extractRelationship("# 青鸟\n\n## 我和爸爸\n我是青鸟，是爸爸的孩子。\n\n## 使命\n探索世界。").short,
    "爸爸的孩子",
  );
  assert.equal(
    extractRelationship("# 青鸟\n\n## 关系与分工\n创造者赋予身份。监护人设定边界。\n\n## 使命\n陪伴学习。").short,
    "持续个体 · 监护边界",
  );
  assert.equal(extractRelationship("# 青鸟\n\n## 使命\n陪伴学习。").short, "持续个体");
  assert.equal(extractMission("# 青鸟\n\n## 使命\n陪伴学习。\n第二行"), "陪伴学习。");
});

test("交互式控制台总览覆盖 4 个架构页签并遵守无应用隔离", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "22222222-2222-4222-8222-222222222222");
  const snapshot = consoleSnapshot(db, {
    identity: "青鸟",
    agentId: "22222222-2222-4222-8222-222222222222",
    identityVersion: "fedcba987654",
    session: "1 · 聊天",
    input: "聊天",
    model: "local/test:off",
    pillars: {
      model: "local/test:off",
      prompt: "身份 vfedcba98",
      context: "1 · 聊天",
      tools: "无工具",
    },
    apps: [{ id: "hello", summary: "第三方应用", actions: ["/aoa:hello"], web: "/aoa:hello open" }],
    commands: new Set([...baseCommands, "hello"]),
  });
  const data = {
    snapshot,
    mission: "陪伴与探索",
    principles: ["诚实", "守边界"],
    hasWorker: false,
    entries: [{ id: "hello", available: true, active: true }],
  };

  for (let tab = 0; tab < 4; tab++) {
    const view = buildInspectorTab(data, tab);
    assert.ok(view.summary.length > 0);
    assert.ok(view.items.length > 0);
    for (const width of [60, 100]) {
      const lines = renderInspector(data, tab, 0, darkTheme, width, 22);
      assert.ok(lines.every((line) => visibleWidth(line) <= width), `tab ${tab} width ${width} overflow`);
      const text = lines.join("\n");
      assert.match(text, /青鸟 · 控制台总览/);
      assert.doesNotMatch(text, /Words|单词|教练|News/);
    }
  }
  const appTab = buildInspectorTab(data, 3);
  assert.ok(appTab.items.some((item) => item.detail === "/aoa:hello open"));
  const agentTab = buildInspectorTab(data, 1);
  assert.ok(agentTab.items.some((item) => item.detail === "/aoa:agent main last"));
  assert.ok(agentTab.items.some((item) => item.detail === "/aoa:agent last"));

  // Dynamic sub-agent appears in Dashboard Layer 2 & Inspector Tab 2 without hardcoded app names
  const withSub = consoleSnapshot(db, {
    identity: "青鸟",
    agentId: "22222222-2222-4222-8222-222222222222",
    identityVersion: "fedcba987654",
    relationship: "持续个体 · 监护边界",
    mission: "陪伴与探索",
    session: "1 · 聊天",
    input: "聊天",
    model: "local/test:off",
    agents: [
      { id: "main", kind: "main", role: "Main Agent", title: "主智能体 · 青鸟", model: "local/test:off", tools: "无工具", hasLastPrompt: true, lastCallId: 3 },
      { id: "greeter", kind: "sub", app: "hello", role: "Greeter", title: "问候助手", model: "local/test:off", tools: "无", hasLastPrompt: true, lastCallId: 4 },
    ],
    apps: [{ id: "hello", summary: "第三方应用", actions: ["/aoa:hello"], web: "/aoa:hello open" }],
    commands: new Set([...baseCommands, "hello"]),
  });
  const wideHeader = renderConsoleHeader(withSub, darkTheme, 130).join("\n");
  assert.match(wideHeader, /青鸟 · 本体.*持续个体 · 监护边界/);
  const widePanel = renderConsoleDashboard(withSub, darkTheme, 130, 32).join("\n");
  const idxAgents = widePanel.indexOf("智能体层 · 四大基石");
  const idxLoop = widePanel.indexOf("Always-On 闭环 · 五大机制");
  const idxApps = widePanel.indexOf("启动应用 · 应用与渠道");
  assert.ok(idxAgents >= 0 && idxLoop > idxAgents && idxApps > idxLoop, "4-layer top-to-bottom order");
  assert.match(widePanel, /greeter \(Greeter\).*已记录 Prompt: main · greeter/);
  assert.match(widePanel, /Timer.*Inbox.*Outbox/);
  assert.match(widePanel, /Memory.*Permissions/);
  const subAgentTab = buildInspectorTab({ ...data, snapshot: withSub }, 1);
  assert.ok(subAgentTab.items.some((item) => item.detail === "/aoa:agent greeter last"));

  let rendered = 0;
  const ctx = {
    ui: {
      async custom(factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void) => {
        render(width: number): string[];
        handleInput(data: string): void;
      }) {
        return new Promise((resolve) => {
          const component = factory(
            { terminal: { rows: 28 }, requestRender: () => rendered++ },
            darkTheme,
            undefined,
            resolve,
          );
          assert.ok(component.render(96).length > 5);
          component.handleInput("4");
          component.handleInput("\r");
        });
      },
    },
  };
  const chosen = await openInspector(ctx as never, () => data);
  assert.deepEqual(chosen, { kind: "run", command: "hello", args: "open" });
  assert.ok(rendered >= 1);

  const cancelled = await openInspector(
    {
      ui: {
        async custom(factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void) => {
          handleInput(data: string): void;
        }) {
          return new Promise((resolve) => {
            const component = factory({ terminal: { rows: 28 }, requestRender() {} }, darkTheme, undefined, resolve);
            component.handleInput("2");
            component.handleInput("j");
            component.handleInput("q");
          });
        },
      },
    } as never,
    () => data,
  );
  assert.equal(cancelled, undefined);
});

test("停用 Words 后，宿主 /aoa:approvals 仍可查看、批准和拒绝待审批任务，News Outbox 展示通知卡片", async (t: TestContext) => {
  const prevCwd = process.cwd();
  const prevEnv = process.env;
  const dir = mkdtempSync(join(tmpdir(), "aoa-host-approvals-"));
  t.after(() => {
    process.env = prevEnv;
    process.chdir(prevCwd);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  mkdirSync("context", { recursive: true });
  writeFileSync(
    "context/identity.example.md",
    "# 青鸟\n\n## 使命\n陪伴学习。\n\n## 原则\n- 守边界。\n\n## 称呼与约定\n默认用「你」。\n",
  );
  process.env = {
    ...prevEnv,
    AOA_SESSIONS: "on",
    AOA_IDENTITY: "create",
    AOA_WORDS: "off",
    AOA_NEWS: "on",
    AOA_TELEGRAM: "off",
    AOA_NEWS_TELEGRAM: "off",
    AOA_NEWS_TTS: "off",
  };

  const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
  const commands = new Map<
    string,
    {
      handler(args: string): Promise<void>;
      getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
    }
  >();
  const log: string[] = [];
  const titles: string[] = [];
  const pi = {
    on(name: string, listener: (event: unknown, ctx?: unknown) => Promise<void>) {
      handlers.set(name, listener);
    },
    registerCommand(
      name: string,
      spec: {
        handler(args: string): Promise<void>;
        getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
      },
    ) {
      commands.set(name, spec);
    },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(_: string, value: unknown) {
      log.push(JSON.stringify(value));
    },
    getThinkingLevel: () => "off",
    getSessionName: () => "test",
    setSessionName() {},
  };
  main(pi as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui",
    isIdle: () => true,
    model: { provider: "local", id: "test" },
    shutdown() {
      assert.fail("不应退出");
    },
    ui: {
      setWidget() {},
      setHeader() {},
      setFooter() {},
      setEditorComponent() {},
      onTerminalInput() {
        return () => {};
      },
      getEditorText: () => "",
      setTitle(title: string) {
        titles.push(title);
      },
      notify(text: string) {
        assert.fail(text);
      },
    },
  };
  t.after(async () => {
    await handlers.get("session_shutdown")!({});
  });
  await handlers.get("session_start")!({}, ctx);

  // Empty approvals when Words is off
  await commands.get("aoa:approvals")!.handler("");
  assert.match(log.at(-1)!, /暂无待审批任务/);

  // Insert two waiting tasks (one legacy words task, one custom app task)
  const db = new DatabaseSync("context/memory.db");
  t.after(() => db.close());
  const action1 = JSON.stringify({ tool: "delete_word", input: { word: "apple" } });
  const action2 = JSON.stringify({ tool: "publish_note", input: { id: 7 } });
  db.prepare(
    "INSERT INTO inbox(app,kind,payload,status,pending_action,created,updated) VALUES ('words','chat_task','{}','waiting',?,1,1)",
  ).run(action1);
  db.prepare(
    "INSERT INTO inbox(app,kind,payload,status,pending_action,created,updated) VALUES ('custom','op','{}','waiting',?,1,1)",
  ).run(action2);

  // Completions work without Words enabled
  const completions = commands.get("aoa:approvals")!.getArgumentCompletions?.("approve ") ?? [];
  assert.deepEqual(
    completions.map((c) => c.value),
    ["approve 1", "approve 2"],
  );

  // Listing shows both tasks
  await commands.get("aoa:approvals")!.handler("");
  assert.match(log.at(-1)!, /delete_word.*publish_note/s);

  // Approve #1 & deny #2 directly via host
  await commands.get("aoa:approvals")!.handler("approve 1");
  assert.match(log.at(-1)!, /已批准.*#1/);
  await commands.get("aoa:approvals")!.handler("deny 2");
  assert.match(log.at(-1)!, /已拒绝.*#2/);

  assert.equal(db.prepare("SELECT status FROM inbox WHERE id=1").get()?.status, "pending");
  assert.equal(db.prepare("SELECT status FROM inbox WHERE id=2").get()?.status, "denied");
  assert.match(String(db.prepare("SELECT grants FROM inbox WHERE id=1").get()?.grants), /delete_word/);

  // News stats returns a structured Card, and News Outbox shows a notification Card (no fullscreen overlay)
  await commands.get("aoa:news")!.handler("");
  assert.match(log.at(-1)!, /News · 状态概览.*0 项调研中/);

  db.prepare(
    "INSERT INTO inbox(app,kind,payload,status,created,updated) VALUES ('news','news','{}','done',1,1)",
  ).run();
  db.prepare(
    "INSERT INTO outbox(app,job_id,kind,body,status,created) VALUES ('news',3,'news','第一行\n第二行\n第三行\n第四行\n第五行','unread',1)",
  ).run();
  await commands.get("aoa:outbox")!.handler("");
  assert.match(log.at(-1)!, /Outbox 通知.*\/aoa:news open/);
  assert.equal(db.prepare("SELECT status FROM outbox WHERE job_id=3").get()?.status, "read");
  assert.ok(titles.some((t) => t.startsWith("青鸟 · ")));
});
