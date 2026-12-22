import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  foregroundAnsi,
  stripTerminalSequences,
  styleTextWithAnsi,
  visibleWidth,
} from "@earendil-works/pi-tui";
import main from "../extensions/main.ts";
import { openDb } from "../runtime/db.ts";
import { installGoals } from "../core/goals.ts";
import { renderCard, type Palette } from "../channels/tui/cards.ts";
import { modalTones, paintPanelLine, panelBg } from "../channels/tui/theme.ts";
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
} from "../channels/tui/views.ts";
import { outboxCard } from "../apps/news/ui.ts";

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

test("控制台 3+5+(N+1) 异构 Bento 与 2×2/紧凑响应式分层清晰呈现本体、智能体、五大机制与应用渠道（明暗主题与全宽屏）", (t) => {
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
    for (const width of [36, 64, 80, 100, 110, 120, 140, 160, 180]) {
      const header = renderConsoleHeader(snapshot, theme, width);
      const dashboard = renderConsoleDashboard(snapshot, theme, width, 32);
      const standardDash = renderConsoleDashboard(snapshot, theme, width, 26);
      const compactDash = renderConsoleDashboard(snapshot, theme, width, 18);
      const footer = renderConsoleFooter(snapshot, theme, width);
      const all = [...header, ...dashboard, ...standardDash, ...compactDash, ...footer];
      assert.ok(all.every((line) => visibleWidth(line) <= width), `width ${width} overflow`);
      const maxTall = width >= 116 ? 15 : 10;
      assert.ok(
        dashboard.length <= maxTall,
        `width ${width} tall dashboard too tall (${dashboard.length} > ${maxTall})`,
      );
      assert.ok(standardDash.length <= 10, `width ${width} standard dashboard too tall (${standardDash.length})`);
      assert.ok(compactDash.length <= 7, `width ${width} compact too tall (${compactDash.length})`);
      assert.match(header.join(" "), /青鸟.*心跳.*运行.*长期目标/);
      // Slim footer: no redundant heartbeat/model/app command clutter
      assert.match(footer.join(" "), /输入 → 聊天.*会话 1 · 日常对话/);
      assert.doesNotMatch(footer.join(" "), /♥|♡|主模型|\/aoa:goals|\/aoa:agent|\/aoa:app/);
      if (width >= 100) {
        // Standard (24 <= rows < 30): 5-line framed cards × 2 rows = 10 lines
        assert.equal(standardDash.length, 10, `width ${width} expected 10-line standard framed 2x2 grid`);
        assert.match(standardDash[0], /^┌─+┐ ┌─+┐$/, `width ${width} standard row 1 top border`);
        assert.match(standardDash[4], /^└─+┘ └─+┘$/, `width ${width} standard row 1 bottom border`);
        assert.match(standardDash[5], /^┌─+┐ ┌─+┐$/, `width ${width} standard row 2 top border`);
        assert.match(standardDash[9], /^└─+┘ └─+┘$/, `width ${width} standard row 2 bottom border`);
        // Compact (rows < 24): borderless 2×2 tinted cards (3 + 1 + 3 = 7 lines)
        assert.equal(compactDash.length, 7, `width ${width} expected 7-line compact 2x2 grid`);
        assert.equal(compactDash[3], "", `width ${width} expected blank row gutter in compact 2x2 grid`);
        assert.doesNotMatch(compactDash.join("\n"), /[┌┐└┘]/);

        const panel = dashboard.join("\n");
        if (width >= 116) {
          // Wide Tall (width >= 116, rows >= 30): 3 + 5 + (N+1) Framed Bento Grid = 15 lines
          assert.equal(dashboard.length, 15, `width ${width} expected 15-line 3+5+2 framed bento grid`);
          assert.match(dashboard[0], /^┌─+┐ ┌─+┐ ┌─+┐$/, `width ${width} row 1 top border`);
          assert.match(dashboard[4], /^└─+┘ └─+┘ └─+┘$/, `width ${width} row 1 bottom border`);
          assert.match(dashboard[5], /^┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐$/, `width ${width} row 2 top border`);
          assert.match(dashboard[9], /^└─+┘ └─+┘ └─+┘ └─+┘ └─+┘$/, `width ${width} row 2 bottom border`);
          assert.match(dashboard[10], /^┌─+┐ ┌─+┐$/, `width ${width} row 3 pure-mode top border`);
          assert.match(dashboard[14], /^└─+┘ └─+┘$/, `width ${width} row 3 pure-mode bottom border`);
          assert.match(
            dashboard[1],
            /^│ ◆ 青鸟 · 本体.*│ │ ◆ 主 Agent · 四大基石.*│ │ ◆ 子 Agents · 角色.*纯本体.*│$/,
          );
          assert.match(dashboard[3], /\/aoa:identity.*\/aoa:goals.*\/aoa:agent main.*\/aoa:agent last/);
          assert.match(
            dashboard[6],
            /^│ ◆ Timer · 唤醒.*│ │ ◆ Inbox · 队列.*│ │ ◆ Outbox · 送达.*│ │ ◆ Memory · 记忆.*│ │ ◆ Permissions.*│$/,
          );
          assert.match(dashboard[7], /0 运行 · 0 暂停.*空闲.*0 项未读.*0 条笔记.*0 待审批/);
          assert.match(
            dashboard[8],
            /\/aoa:timer.*\/aoa:inbox.*\/aoa:outbox list.*\/aoa:memory.*\/aoa:permissions/,
          );
          assert.match(dashboard[11], /^│ ◆ 应用 · 纯本体模式.*│ │ ◆ 渠道 · Telegram.*│$/);
          assert.match(dashboard[12], /已停用或未安装应用.*● Telegram (收件与回执)?已开启/);
          assert.match(dashboard[13], /\/aoa:app.*\/aoa:app.*F2 总览/);
        } else {
          // 100 <= width < 116 at rows >= 30 stays on 10-line 2×2 Framed Bento Grid
          assert.equal(dashboard.length, 10, `width ${width} expected 10-line 2x2 framed grid`);
          assert.match(dashboard[0], /^┌─+┐ ┌─+┐$/);
          assert.match(dashboard[1], /^│ ◆ 青鸟 · 本体.*│ │ ◆ 智能体 · 四大基石.*│$/);
          assert.match(dashboard[6], /^│ ◆ Always-On · 五大机制.*│ │ ◆ 启动应用 · 渠道.*│$/);
        }
        for (const mech of ["Inbox", "Timer", "Memory", "Permissions", "Outbox"]) {
          assert.ok(panel.includes(mech), `missing ${mech}`);
        }
        assert.match(panel, /Telegram (收件与回执)?已开启/);
        assert.match(panel, /纯本体模式/);
        assert.doesNotMatch(panel, /Words|单词|教练|复习|enqueue_task/);
      }
      if (width >= 140) {
        const panel = dashboard.join("\n");
        assert.match(panel, /Prompt vabcdef12/);
        assert.match(panel, /Model .*Ctx .*Tools 无工具/);
        assert.match(panel, /无活跃子角色/);
      }
    }
  }
});

test("控制台 3+5+3 异构 Bento 呈现独立五大机制卡片、动态应用卡片与实时高亮（140×36）", (t) => {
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
  assert.equal(lines.length, 15);
  assert.match(lines[0], /^┌─+┐ ┌─+┐ ┌─+┐$/);
  assert.match(lines[4], /^└─+┘ └─+┘ └─+┘$/);
  assert.match(lines[5], /^┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐$/);
  assert.match(lines[9], /^└─+┘ └─+┘ └─+┘ └─+┘ └─+┘$/);
  assert.match(lines[10], /^┌─+┐ ┌─+┐ ┌─+┐$/);
  assert.match(lines[14], /^└─+┘ └─+┘ └─+┘$/);
  assert.ok(lines.every((l) => visibleWidth(l) === 140));
  // Row 1: Identity + Main Agent (Four Pillars) + Sub-Agents
  assert.match(lines[1], /^│ ◆ 青鸟 · 本体 · 33333333.*待命.*♥ 3.*│ │ ◆ 主 Agent · 四大基石.*Prompt v84e3d06.*│ │ ◆ 子 Agents · 角色.*2 个活跃.*│$/);
  assert.match(lines[2], /爸爸的孩子.*运行 3.*目标 0.*Model .*Ctx .*Tools .*worker · researcher/);
  assert.match(lines[3], /\/aoa:identity\s+\/aoa:goals\s+\/aoa:heartbeat.*\/aoa:agent main\s+\/aoa:agent last.*\/aoa:agent\s+\/aoa:agent last\s+F2/);
  // Row 2: 5 independent Always-On mechanism cards
  assert.match(lines[6], /◆ Timer · 唤醒.*◆ Inbox · 队列.*◆ Outbox · 送达.*◆ Memory · 记忆.*◆ Permissions/);
  assert.match(lines[7], /2 运行 · 0 暂停.*空闲.*#329.*● 5 项未读.*2 条笔记.*0 待审批/);
  assert.match(lines[8], /\/aoa:timer.*\/aoa:inbox.*\/aoa:outbox list.*\/aoa:memory.*\/aoa:permissions/);
  // Row 3: Dynamic apps (words, news) + Telegram channel card
  assert.match(lines[11], /^│ ● words.*#328 已完成.*│ │ ● news.*#329 已完成.*│ │ ◆ 渠道 · Telegram.*│$/);
  assert.match(lines[12], /504 词 · 484 到期.*0 项调研中 · 1 份未读.*● Telegram 收件与回执已开启/);
  assert.match(lines[13], /\/aoa:words open.*\/aoa:news open.*\/aoa:app\s+·\s+F2 总览/);
});

test("paintPanelLine 在嵌套 ANSI 重置与截断下保持面板背景色与精确宽度（明暗真彩色主题）", () => {
  const bg = "\x1b[48;2;18;34;38m";
  // Nested \x1b[0m, \x1b[49m, compound \x1b[22;49m, and inner pill background
  const input =
    "\x1b[38;2;91;211;255m▎ ◆ 青鸟\x1b[39m " +
    "\x1b[38;2;92;225;190m\x1b[48;2;20;57;52m\x1b[1m 待命 \x1b[22;49m\x1b[39m" +
    " \x1b[0m♥ 81\x1b[49m";
  const painted = paintPanelLine(bg, input, 32);
  assert.equal(visibleWidth(painted), 32);
  assert.ok(painted.startsWith(bg), "line must start with panel bg");
  assert.ok(painted.endsWith("\x1b[0m"), "line must end with full reset");
  // Every \x1b[0m, \x1b[49m, or \x1b[22;49m inside the body must immediately re-inject bg
  const body = painted.slice(0, -"\x1b[0m".length);
  for (const resetSeq of ["\x1b[0m", "\x1b[49m", "\x1b[22;49m"]) {
    let pos = 0;
    let found = 0;
    while ((pos = body.indexOf(resetSeq, pos)) !== -1) {
      found++;
      assert.equal(
        body.slice(pos + resetSeq.length, pos + resetSeq.length + bg.length),
        bg,
        `expected panel bg immediately after ${JSON.stringify(resetSeq)}`,
      );
      pos += resetSeq.length;
    }
    assert.ok(found >= 1, `expected to test ${JSON.stringify(resetSeq)}`);
  }

  // CJK overflow truncation still yields exact target width with bg restored after truncate's \x1b[0m
  const overflowed = paintPanelLine(bg, "\x1b[38;2;91;211;255m陪伴爸爸和家人持续探索世界\x1b[39m", 15);
  assert.equal(visibleWidth(overflowed), 15);
  assert.ok(overflowed.endsWith("\x1b[0m"));
  assert.ok(overflowed.includes("\x1b[0m" + bg), "bg must be re-injected after truncateToWidth reset");

  // Truecolor ANSI theme produces all 10 distinct dark & light rich surface fills, crisp borders, and clean 1-space gutters
  const makeAnsiTheme = (appearance: "dark" | "light"): Palette => ({
    appearance,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    style: (text, options) =>
      styleTextWithAnsi(
        text,
        options.fg && typeof options.fg !== "string" ? foregroundAnsi(options.fg, "truecolor") : undefined,
        options.bg && typeof options.bg !== "string" ? backgroundAnsi(options.bg, "truecolor") : undefined,
        options,
      ),
  });
  const ansiDark = makeAnsiTheme("dark");
  const ansiLight = makeAnsiTheme("light");
  assert.equal(panelBg(ansiDark, "panelIdentityBg"), "\x1b[48;2;20;62;68m");
  assert.equal(panelBg(ansiDark, "panelAgentsBg"), "\x1b[48;2;25;34;72m");
  assert.equal(panelBg(ansiDark, "panelSubAgentsBg"), "\x1b[48;2;44;28;70m");
  assert.equal(panelBg(ansiDark, "panelTimerBg"), "\x1b[48;2;44;54;20m");
  assert.equal(panelBg(ansiDark, "panelInboxBg"), "\x1b[48;2;22;41;66m");
  assert.equal(panelBg(ansiDark, "panelRuntimeBg"), "\x1b[48;2;62;46;18m");
  assert.equal(panelBg(ansiDark, "panelMemoryBg"), "\x1b[48;2;62;24;48m");
  assert.equal(panelBg(ansiDark, "panelPermissionsBg"), "\x1b[48;2;63;24;26m");
  assert.equal(panelBg(ansiDark, "panelAppsBg"), "\x1b[48;2;22;58;30m");
  assert.equal(panelBg(ansiDark, "panelChannelBg"), "\x1b[48;2;22;45;56m");
  assert.equal(panelBg(ansiLight, "panelIdentityBg"), "\x1b[48;2;228;244;245m");
  assert.equal(panelBg(ansiLight, "panelAgentsBg"), "\x1b[48;2;233;238;250m");
  assert.equal(panelBg(ansiLight, "panelSubAgentsBg"), "\x1b[48;2;241;234;251m");
  assert.equal(panelBg(ansiLight, "panelTimerBg"), "\x1b[48;2;241;246;226m");
  assert.equal(panelBg(ansiLight, "panelInboxBg"), "\x1b[48;2;230;241;250m");
  assert.equal(panelBg(ansiLight, "panelRuntimeBg"), "\x1b[48;2;250;243;226m");
  assert.equal(panelBg(ansiLight, "panelMemoryBg"), "\x1b[48;2;250;232;243m");
  assert.equal(panelBg(ansiLight, "panelPermissionsBg"), "\x1b[48;2;251;233;234m");
  assert.equal(panelBg(ansiLight, "panelAppsBg"), "\x1b[48;2;230;245;233m");
  assert.equal(panelBg(ansiLight, "panelChannelBg"), "\x1b[48;2;229;243;248m");

  const db = openDb(":memory:");
  try {
    installGoals(db, "44444444-4444-4444-8444-444444444444");
    const snap = consoleSnapshot(db, {
      identity: "青鸟",
      agentId: "44444444-4444-4444-8444-444444444444",
      identityVersion: "12345678abcd",
      session: "1 · 聊天",
      input: "聊天",
      model: "local/test:off",
      apps: [],
      commands: baseCommands,
    });
    for (const [theme, r1, r2, r3] of [
      [
        ansiDark,
        [
          "\x1b[48;2;20;62;68m\x1b[38;2;68;178;186m",
          "\x1b[48;2;25;34;72m\x1b[38;2;88;116;214m",
          "\x1b[48;2;44;28;70m\x1b[38;2;154;110;226m",
        ],
        [
          "\x1b[48;2;44;54;20m\x1b[38;2;154;184;56m",
          "\x1b[48;2;22;41;66m\x1b[38;2;74;144;217m",
          "\x1b[48;2;62;46;18m\x1b[38;2;194;146;56m",
          "\x1b[48;2;62;24;48m\x1b[38;2;196;84;152m",
          "\x1b[48;2;63;24;26m\x1b[38;2;200;82;88m",
        ],
        [
          "\x1b[48;2;22;58;30m\x1b[38;2;78;174;94m",
          "\x1b[48;2;22;45;56m\x1b[38;2;74;154;184m",
        ],
      ],
      [
        ansiLight,
        [
          "\x1b[48;2;228;244;245m\x1b[38;2;42;138;146m",
          "\x1b[48;2;233;238;250m\x1b[38;2;68;94;186m",
          "\x1b[48;2;241;234;251m\x1b[38;2;118;75;194m",
        ],
        [
          "\x1b[48;2;241;246;226m\x1b[38;2;110;138;28m",
          "\x1b[48;2;230;241;250m\x1b[38;2;46;114;184m",
          "\x1b[48;2;250;243;226m\x1b[38;2;176;124;34m",
          "\x1b[48;2;250;232;243m\x1b[38;2;166;58;124m",
          "\x1b[48;2;251;233;234m\x1b[38;2;173;58;64m",
        ],
        [
          "\x1b[48;2;230;245;233m\x1b[38;2;52;142;72m",
          "\x1b[48;2;229;243;248m\x1b[38;2;46;124;154m",
        ],
      ],
    ] as const) {
      const rendered = renderConsoleDashboard(snap, theme, 140, 36);
      assert.equal(rendered.length, 15);
      // Row 1 (lines 0..4): 3 framed cards separated by "\x1b[0m "
      for (let i = 0; i < 5; i++) {
        assert.equal(visibleWidth(rendered[i]), 140);
        assert.ok(rendered[i].startsWith(r1[0]), `row 1 line ${i} missing identity bg+border`);
        assert.ok(rendered[i].includes("\x1b[0m " + r1[1]), `row 1 line ${i} missing main-agent gutter`);
        assert.ok(rendered[i].includes("\x1b[0m " + r1[2]), `row 1 line ${i} missing sub-agents gutter`);
        assert.ok(rendered[i].endsWith("\x1b[0m"), `row 1 line ${i} missing trailing reset`);
      }
      // Row 2 (lines 5..9): 5 independent Always-On cards separated by "\x1b[0m "
      for (let i = 5; i < 10; i++) {
        assert.equal(visibleWidth(rendered[i]), 140);
        assert.ok(rendered[i].startsWith(r2[0]), `row 2 line ${i} missing timer bg+border`);
        for (let k = 1; k < 5; k++) {
          assert.ok(rendered[i].includes("\x1b[0m " + r2[k]), `row 2 line ${i} missing card ${k} gutter`);
        }
        assert.ok(rendered[i].endsWith("\x1b[0m"), `row 2 line ${i} missing trailing reset`);
      }
      // Row 3 (lines 10..14): Pure mode 2 cards (Apps + Telegram channel) separated by "\x1b[0m "
      for (let i = 10; i < 15; i++) {
        assert.equal(visibleWidth(rendered[i]), 140);
        assert.ok(rendered[i].startsWith(r3[0]), `row 3 line ${i} missing apps bg+border`);
        assert.ok(rendered[i].includes("\x1b[0m " + r3[1]), `row 3 line ${i} missing channel gutter`);
        assert.ok(rendered[i].endsWith("\x1b[0m"), `row 3 line ${i} missing trailing reset`);
      }
      const plain = rendered.map((l) => stripTerminalSequences(l));
      assert.match(plain[0], /^┌─+┐ ┌─+┐ ┌─+┐$/);
      assert.match(plain[4], /^└─+┘ └─+┘ └─+┘$/);
      assert.match(plain[5], /^┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐$/);
      assert.match(plain[9], /^└─+┘ └─+┘ └─+┘ └─+┘ └─+┘$/);
      assert.match(plain[10], /^┌─+┐ ┌─+┐$/);
      assert.match(plain[14], /^└─+┘ └─+┘$/);
      assert.doesNotMatch(plain.join("\n"), /Words|单词|教练/);
    }
  } finally {
    db.close();
  }
});

test("4 种应用组合、第三方应用与 >3 应用折叠在全尺寸响应式分层下严守纯本体隔离", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "55555555-5555-4555-8555-555555555555");
  const now = Date.now();
  db.prepare("INSERT INTO heartbeat VALUES ('main', 123, '待命', '', ?, 12, ?)").run(now, now - 45_000);

  const combos = [
    { name: "none", apps: [] },
    {
      name: "words-only",
      apps: [{ id: "words", summary: "100 词 · 10 到期", actions: ["/aoa:words"], web: "/aoa:words open" }],
    },
    {
      name: "news-only",
      apps: [{ id: "news", summary: "0 项调研中 · 1 份未读", actions: ["/aoa:news"], web: "/aoa:news open" }],
    },
    {
      name: "both",
      apps: [
        { id: "words", summary: "100 词 · 10 到期", actions: ["/aoa:words"], web: "/aoa:words open" },
        { id: "news", summary: "0 项调研中 · 1 份未读", actions: ["/aoa:news"], web: "/aoa:news open" },
      ],
    },
    {
      name: "third-party-hello",
      apps: [{ id: "hello", summary: "问候服务准备就绪", actions: ["/aoa:hello"] }],
    },
  ];

  for (const combo of combos) {
    const hasWords = combo.apps.some((a) => a.id === "words");
    const hasNews = combo.apps.some((a) => a.id === "news");
    const snap = consoleSnapshot(
      db,
      {
        identity: "青鸟",
        agentId: "55555555-5555-4555-8555-555555555555",
        identityVersion: "abcdef123456",
        session: "1 · 日常对话",
        input: "聊天",
        model: "deepseek/deepseek-flash:high",
        pillars: {
          model: "deepseek/deepseek-flash:high",
          prompt: "身份 vabcdef12",
          context: "1 · 日常对话",
          tools: hasWords ? "enqueue_task" : "无工具",
        },
        apps: combo.apps,
        telegram: "Telegram 已关闭",
        commands: baseCommands,
      },
      now,
    );

    for (const [w, h] of [
      [140, 36],
      [120, 30],
      [110, 32],
      [100, 26],
      [110, 18],
      [80, 26],
      [64, 18],
      [36, 18],
    ]) {
      const lines = renderConsoleDashboard(snap, darkTheme, w, h);
      assert.ok(lines.every((l) => visibleWidth(l) <= w), `${combo.name} ${w}x${h} overflow`);
      const maxH = h < 24 ? 7 : w >= 116 && h >= 30 ? 15 : 10;
      assert.ok(lines.length <= maxH, `${combo.name} ${w}x${h} too tall (${lines.length} > ${maxH})`);
      const text = lines.join("\n");
      assert.ok(text.includes("青鸟"), `${combo.name} ${w}x${h} missing identity`);
      assert.equal(text.includes("/aoa:words open"), hasWords, `${combo.name} ${w}x${h} words launcher`);
      assert.equal(text.includes("/aoa:news open"), hasNews, `${combo.name} ${w}x${h} news launcher`);
      if (combo.name === "third-party-hello") {
        assert.ok(text.includes("hello"), `hello ${w}x${h} missing app id`);
        assert.ok(text.includes("/aoa:hello"), `hello ${w}x${h} missing /aoa:hello`);
      }
      if (!hasWords) assert.doesNotMatch(text, /Words|words|单词|教练|复习|enqueue_task/);
      if (!hasNews) assert.doesNotMatch(text, /News|news|简报|调研/);
      if (w >= 116 && h >= 30) {
        assert.equal(lines.length, 15);
        assert.match(lines[0], /^┌─+┐ ┌─+┐ ┌─+┐$/);
        assert.match(lines[5], /^┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐$/);
        const expectedRow3Cards = combo.apps.length === 0 ? 2 : combo.apps.length + 1;
        const row3Pattern = new RegExp(`^${Array(expectedRow3Cards).fill("┌─+┐").join(" ")}$`);
        assert.match(lines[10], row3Pattern, `${combo.name} ${w}x${h} row 3 card count`);
        assert.match(lines[12], /○ Telegram 已关闭/);
      } else if (w >= 100 && h >= 24) {
        assert.equal(lines.length, 10);
        assert.match(lines[0], /^┌─+┐ ┌─+┐$/);
        assert.match(lines[3], /\/aoa:identity.*\/aoa:goals.*\/aoa:agent.*F2/);
        assert.match(lines[8], /\/aoa:outbox list/);
        assert.ok(text.includes("/aoa:app"));
      }
    }
  }

  // >3 apps folds remaining into a +K 应用 card so Row 3 stays readable (5 cards max)
  const manySnap = consoleSnapshot(
    db,
    {
      identity: "青鸟",
      agentId: "55555555-5555-4555-8555-555555555555",
      identityVersion: "abcdef123456",
      session: "1 · 日常对话",
      input: "聊天",
      model: "local/test:off",
      apps: [
        { id: "alpha", summary: "应用 A", actions: ["/aoa:alpha"] },
        { id: "beta", summary: "应用 B", actions: ["/aoa:beta"] },
        { id: "gamma", summary: "应用 C", actions: ["/aoa:gamma"] },
        { id: "delta", summary: "应用 D", actions: ["/aoa:delta"] },
        { id: "epsilon", summary: "应用 E", actions: ["/aoa:epsilon"] },
      ],
      telegram: "Telegram 未配置",
      commands: baseCommands,
    },
    now,
  );
  const manyLines = renderConsoleDashboard(manySnap, darkTheme, 140, 36);
  assert.equal(manyLines.length, 15);
  assert.ok(manyLines.every((l) => visibleWidth(l) === 140));
  assert.match(manyLines[10], /^┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐ ┌─+┐$/);
  assert.match(manyLines[11], /● alpha.*● beta.*● gamma.*◆ \+2 应用.*◆ 渠道 · Telegram/);
  assert.match(manyLines[12], /delta · epsilon.*○ Telegram 未配置/);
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
    { id: 5, kind: "news", origin: "News · 调研", status: "running", attempts: 1, error: null },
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

  const newsCard = outboxCard("News · 简报通知 · 输出 #3", "标题\n要点一\n要点二\n要点三\n要点四\n要点五", true);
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
  const failed = { id: "tea", available: true, active: true, failure: "读不懂的代码" };
  const { summary } = buildInspectorTab({ ...data, entries: [failed] }, 3);
  assert.deepEqual(summary[1], { label: "tea", value: "✕ 启动失败 · 读不懂的代码", alert: true });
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
  const wideLines = renderConsoleDashboard(withSub, darkTheme, 130, 32);
  const widePanel = wideLines.join("\n");
  assert.equal(wideLines.length, 15);
  assert.match(wideLines[1], /│ ◆ 青鸟 · 本体.*│ │ ◆ 主 Agent · 四大基石.*│ │ ◆ 子 Agents · 角色.*1 个活跃.*│$/);
  assert.match(wideLines[6], /│ ◆ Timer · 唤醒.*│ │ ◆ Inbox · 队列.*│ │ ◆ Outbox · 送达.*│ │ ◆ Memory · 记忆.*│ │ ◆ Permissions.*│$/);
  assert.match(wideLines[11], /│ ● hello.*│ │ ◆ 渠道 · Telegram.*│$/);
  assert.match(widePanel, /greeter \(Greeter\)/);
  assert.match(widePanel, /\/aoa:hello open/);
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

  // Opaque elevated modal surface in both dark & light truecolor themes (no transparent holes across inner resets)
  const makeAnsiTheme = (appearance: "dark" | "light"): Palette => ({
    appearance,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    style: (text, options) =>
      styleTextWithAnsi(
        text,
        options.fg && typeof options.fg !== "string" ? foregroundAnsi(options.fg, "truecolor") : undefined,
        options.bg && typeof options.bg !== "string" ? backgroundAnsi(options.bg, "truecolor") : undefined,
        options,
      ),
  });
  const modalCases = [
    {
      name: "dark",
      theme: makeAnsiTheme("dark"),
      bg: "\x1b[48;2;26;35;52m",
      headerBg: "\x1b[48;2;18;28;44m",
      selectBg: "\x1b[48;2;39;64;96m",
      activeTabBg: "\x1b[48;2;35;71;104m",
      borderFg: "\x1b[38;2;92;178;214m",
      dividerFg: "\x1b[38;2;62;92;124m",
    },
    {
      name: "light",
      theme: makeAnsiTheme("light"),
      bg: "\x1b[48;2;252;251;247m",
      headerBg: "\x1b[48;2;235;242;248m",
      selectBg: "\x1b[48;2;218;233;248m",
      activeTabBg: "\x1b[48;2;207;228;246m",
      borderFg: "\x1b[38;2;36;118;148m",
      dividerFg: "\x1b[38;2;176;196;210m",
    },
  ] as const;

  for (const tc of modalCases) {
    assert.equal(panelBg(tc.theme, modalTones.bg), tc.bg);
    assert.equal(panelBg(tc.theme, modalTones.headerBg), tc.headerBg);
    assert.equal(panelBg(tc.theme, modalTones.selectBg), tc.selectBg);
    assert.equal(panelBg(tc.theme, modalTones.activeTabBg), tc.activeTabBg);

    for (const boxWidth of [64, 96]) {
      for (let tab = 0; tab < 4; tab++) {
        const lines = renderInspector(data, tab, 1, tc.theme, boxWidth, 24);
        assert.ok(lines.length >= 8, `${tc.name} tab ${tab} expected full modal`);
        for (const [idx, line] of lines.entries()) {
          assert.equal(visibleWidth(line), boxWidth, `${tc.name} tab ${tab} line ${idx} width mismatch`);
          assert.ok(line.startsWith(tc.bg), `${tc.name} tab ${tab} line ${idx} must start with modal bg`);
          assert.ok(line.endsWith("\x1b[0m"), `${tc.name} tab ${tab} line ${idx} must end with reset`);
          // Every inner reset (\x1b[0m or \x1b[...49...m) must immediately re-apply an opaque 48;2; background
          const body = line.slice(0, -"\x1b[0m".length);
          const resetRe = /\x1b\[([0-9;]*)m/g;
          let match: RegExpExecArray | null;
          while ((match = resetRe.exec(body)) !== null) {
            const parts = match[1] === "" ? ["0"] : match[1].split(";");
            if (parts.includes("0") || parts.includes("49")) {
              const rest = body.slice(match.index + match[0].length);
              assert.ok(
                rest.startsWith(tc.bg) || rest.startsWith(tc.headerBg) || rest.startsWith(tc.selectBg),
                `${tc.name} tab ${tab} line ${idx} transparent hole after ${JSON.stringify(match[0])}`,
              );
            }
          }
        }
        // Top & bottom rounded borders on modal bg with crisp border fg
        assert.ok(lines[0].includes(tc.borderFg + "╭"));
        assert.ok(lines.at(-1)!.includes(tc.borderFg + "╰"));
        // Header & tab bar use dedicated headerBg, active tab uses activeTabBg pill
        assert.ok(lines[1].includes(tc.headerBg), `${tc.name} header missing headerBg`);
        assert.ok(lines[2].includes(tc.headerBg), `${tc.name} tab bar missing headerBg`);
        assert.ok(lines[2].includes(tc.activeTabBg), `${tc.name} active tab missing activeTabBg`);
        // Inner dividers use subtle dividerFg between crisp borderFg junctions
        assert.ok(lines[3].includes(tc.borderFg + "├") && lines[3].includes(tc.dividerFg + "─"));
        // Selected action row uses selectBg highlight
        const selectedLine = lines.find((l) => stripTerminalSequences(l).includes("▸ "));
        assert.ok(selectedLine && selectedLine.includes(tc.selectBg), `${tc.name} selected row missing selectBg`);
      }
    }
  }

  // openInspector requests centered overlay with sensible sizing
  let capturedOptions: unknown;
  await openInspector(
    {
      ui: {
        async custom(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void) => {
            handleInput(data: string): void;
          },
          options?: unknown,
        ) {
          capturedOptions = options;
          return new Promise((resolve) => {
            const component = factory({ terminal: { rows: 28 }, requestRender() {} }, darkTheme, undefined, resolve);
            component.handleInput("q");
          });
        },
      },
    } as never,
    () => data,
  );
  assert.deepEqual(capturedOptions, {
    overlay: true,
    overlayOptions: {
      anchor: "center",
      width: "86%",
      minWidth: 60,
      maxHeight: "86%",
      margin: 1,
    },
  });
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
    AOA_IDENTITY: "create",
    AOA_WORDS: "off",
    AOA_NEWS: "on",
    AOA_TELEGRAM: "off",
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
