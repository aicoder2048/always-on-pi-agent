import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { SourceName } from "../../sources.ts";

export const end = Date.parse("2026-12-21T17:03:04Z") / 1000;
export const start = end - 30 * 86400;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
export const names: SourceName[] = ["hn", "devto", "v2ex", "juejin"];

type Reply = { json?: unknown; raw?: string; status?: number; hang?: boolean };
type Fixtures = Record<SourceName, Reply>;

const python = execFileSync("python3", ["-I", "-S", "-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
}).trim();

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function fixture(t: TestContext, replies: Fixtures) {
  const directory = mkdtempSync(join(tmpdir(), "news-last30days-"));
  const harness = join(directory, "fixture.py");
  const log = join(directory, "requests.jsonl");
  writeFileSync(join(directory, "replies.json"), JSON.stringify(replies));
  writeFileSync(
    harness,
    `
import json
import os
import pathlib
import sys
import time

assert sys.argv[1:4] == ["-I", "-S", "-B"]
script, source, term, *window = sys.argv[4:]
sys.path.insert(0, str(pathlib.Path(script).parent))
import search

assert "NEWS_TEST_SECRET" not in os.environ
root = pathlib.Path(__file__).parent
fixture = json.loads((root / "replies.json").read_text())[source]
class Response:
    status = fixture.get("status", 200)
    def read(self, limit):
        assert limit == 512 * 1024 + 1
        raw = fixture.get("raw")
        if raw is None:
            raw = json.dumps(fixture["json"])
        return raw.encode("utf-8")[:limit]

class Connection:
    def __init__(self, host, timeout):
        self.host, self.timeout = host, timeout
    def request(self, method, path, *, body, headers):
        record = {"host": self.host, "method": method, "path": path, "headers": headers,
                  "body": json.loads(body) if body else None, "timeout": self.timeout}
        with (root / "requests.jsonl").open("a") as out:
            out.write(json.dumps(record) + "\\n")
    def getresponse(self):
        if fixture.get("hang"):
            time.sleep(60)
        return Response()
    def close(self):
        pass

search.http.http.client.HTTPSConnection = Connection
sys.argv = [script, source, term, *window]
sys.exit(search.main())
`,
  );
  writeFileSync(
    join(directory, "python3"),
    "#!/bin/sh\nexec " + shellQuote(python) + " -I -S -B " + shellQuote(harness) + ' "$@"\n',
    { mode: 0o700 },
  );
  const path = process.env.PATH;
  const secret = process.env.NEWS_TEST_SECRET;
  process.env.PATH = directory + ":" + (path ?? "");
  process.env.NEWS_TEST_SECRET = "private";
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    if (secret === undefined) delete process.env.NEWS_TEST_SECRET;
    else process.env.NEWS_TEST_SECRET = secret;
    rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    try {
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
}

export function validReplies(): Fixtures {
  const times = [start - 1, start, end, end + 1];
  return {
    hn: {
      json: {
        hits: times.map((at, id) => ({
          objectID: String(id + 1),
          title: "Robot arm",
          story_text: "<p>Robot &amp; arm</p>",
          created_at_i: at,
          points: 10,
          num_comments: 4,
          url: "https://example.com/robot",
        })),
      },
    },
    devto: {
      json: times.map((at, id) => ({
        id: id + 1,
        title: "Robot arm",
        published_at: iso(at),
        description: "Robot article",
        url: "https://dev.to/member/robot-" + id,
        canonical_url: "https://example.com/devto",
        public_reactions_count: 5,
        comments_count: 1,
      })),
    },
    v2ex: {
      json: {
        hits: times.map((at, id) => ({
          _source: {
            id: id + 1,
            title: "Robot 机器人",
            content: "Robot &amp; discussion",
            created: iso(at).slice(0, 19),
            replies: 2,
          },
        })),
      },
    },
    juejin: {
      json: {
        err_no: 0,
        has_more: true,
        cursor: "20",
        data: times.map((at, id) => ({
          result_model: {
            article_id: "744426471012334234" + id,
            article_info: {
              title: "Robot 机器人",
              brief_content: "Robot 文章",
              ctime: String(at),
              view_count: 10,
              digg_count: 7,
              comment_count: 3,
            },
          },
        })),
      },
    },
  };
}
