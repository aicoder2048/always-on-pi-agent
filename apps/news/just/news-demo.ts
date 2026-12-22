import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb } from "../../../runtime/db.ts";
import { installGoals } from "../../../core/goals.ts";
import { createNews } from "../engine.ts";
import { setNewsClock } from "../clock.ts";
import { buildReports, readReports } from "../web/reports.ts";
import type { Block } from "../web/report-page.ts";

const stories = [
  [
    "仓储机器人",
    "新夹爪能抓稳透明杯吗？",
    "透明杯在侧光下容易打滑，换用带纹理的软垫后，十次试抓中有八次成功。",
    "两次失手都发生在杯口有水的情况下。下次需分开记录干杯和湿杯。",
  ],
  [
    "城市观察",
    "河岸步道多了哪些访客？",
    "志愿者第一次在南岸的浅滩拍到了白鹭。",
    "两处浅滩的机位同时拍到了它。仅凭这两段影像，还不能判断有几只白鹭。",
  ],
  [
    "声音实验室",
    "录音棚里的一层软木能隔音吗？",
    "加装软木后，房间里的回声变短了，走廊里仍能听清说话声。",
    "新录音能帮助比较房间内的反射。要测量隔音效果，还需在门外用同一音量复测。",
  ],
  [
    "仓储机器人",
    "换了光照，机械臂还能抓准吗？",
    "在明亮的货架前，机械臂十次抓取成功九次。灯光调暗后，成功次数降到了六次。",
    "这次试验固定了夹爪和物体，单独改变照明。下一步要检查失败时相机是否看清了物体边缘。",
  ],
];

function localAudio(dir: string, id: number, blocks: Block[]) {
  const work = mkdtempSync(join(dir, ".voice-"));
  try {
    const list: string[] = [],
      cues: string[] = [];
    let ms = 0;
    const stamp = () => new Date(ms).toISOString().slice(11, 23).replace(".", ",");
    for (const { k, text } of blocks) {
      const name = k + ".aiff";
      execFileSync("/usr/bin/say", ["-v", "Tingting", "-o", name, text], { cwd: work, timeout: 15000 });
      const seconds = execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", name],
        { cwd: work, encoding: "utf8" },
      );
      const start = stamp();
      ms += Math.round(Number(seconds) * 1000);
      list.push("file " + name);
      cues.push(`${k + 1}\n${start} --> ${stamp()}\n${text}\n`);
    }
    writeFileSync(join(work, "list"), list.join("\n"));
    const path = join(dir, "audio", String(id));
    execFileSync(
      "ffmpeg",
      ["-v", "error", "-f", "concat", "-i", "list", "-codec:a", "libmp3lame", path + ".mp3"],
      { cwd: work, timeout: 30000 },
    );
    writeFileSync(path + ".srt", cues.join("\n"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const db = openDb(":memory:");
installGoals(db, "demo");
const dir = mkdtempSync(join(tmpdir(), "aoa-news-demo-"));
const news = createNews(db, "demo", {
  name: "虚构样例",
  model: "offline",
  async search(input) {
    const [, title, excerpt, changes] = stories[input.job - 1];
    const url = "https://example.org/demo/" + input.job;
    return input.pick
      ? []
      : [
          {
            id: "S1",
            title: "课堂观察记录",
            url,
            origin: url,
            published: new Date(input.now).toISOString().slice(0, 10),
            fetched: input.now,
            excerpt: excerpt + " " + changes,
            fingerprint: title,
          },
        ];
  },
  async pick(input) {
    return {
      kind: "new",
      question: stories[input.job - 1][1],
      why: "课堂演示",
      leads: ["S1"],
      needed: "同一条件下的对照记录",
    };
  },
  async write(input) {
    const [topic, title, summary, changes] = stories[input.job - 1];
    return {
      kind: "report", summary, changes, sources: ["S1"],
      article: {
        title,
        points: [{ section: "值得关注", lead: "下一步观察", text: changes, sources: ["S1"] }],
        coverage: `这次只看了「${topic}」的一份课堂记录，不能推断其他场景下的结果。`,
      },
    };
  },
});
try {
  const date = Date.now();
  for (const [i, [topic]] of stories.entries()) {
    setNewsClock(db, () => date - (stories.length - i - 1) * 3600000 * 12);
    news.command("interest", "add " + topic);
    news.command("news", String(stories.findIndex((row) => row[0] === topic) + 1));
    news.poll();
    await news.idle();
  }
  const reports = readReports(db);
  if (reports.length !== stories.length) throw new Error(news.command("news", "status"));
  const pages = buildReports(dir, reports);
  if (process.platform === "darwin") {
    console.log("正在为两份演示简报制作本机语音，请稍候。");
    mkdirSync(join(dir, "audio"));
    try {
      for (const page of pages.slice(0, 2)) localAudio(dir, page.id, page.blocks);
      console.log("最新两份演示简报含本机合成的 MP3 和字幕，可试连播。");
    } catch {
      console.log("本机语音、ffmpeg 或 ffprobe 不可用，可在文章页尝试浏览器朗读。");
    }
    buildReports(dir, reports);
  }
  console.log("演示使用虚构材料。用浏览器打开下列地址，搜索「抓取」，打开文章，点击朗读。");
  console.log(pathToFileURL(join(dir, "index.html")).href);
} finally {
  await news.close();
  db.close();
}
