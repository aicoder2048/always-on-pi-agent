import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, realpathSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

export type PrivateSite = {
  directory: string;
  published(path: string): { name: string; audio: boolean } | undefined;
};

function range(header: string, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (start <= end) return { start, end };
}

export async function serveFile(site: PrivateSite, path: string, req: IncomingMessage, res: ServerResponse) {
  const root = join(realpathSync(dirname(site.directory)), basename(site.directory));
  const resource = site.published(path);
  if (!resource) return res.writeHead(404).end();
  const { name, audio } = resource;
  if (name.split("/").some((part) => !part || part === "." || part === ".."))
    return res.writeHead(404).end();
  const file = join(root, name);
  if ((await realpath(file)) !== file) return res.writeHead(404).end();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return res.writeHead(404).end();
    const { size } = stat;
    const requested = audio && req.headers.range;
    const part = requested ? range(requested, size) : undefined;
    if (requested && !part) return res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    if (audio) res.setHeader("Accept-Ranges", "bytes");
    if (part) res.setHeader("Content-Range", `bytes ${part.start}-${part.end}/${size}`);
    res.writeHead(part ? 206 : 200, {
      "Content-Type": audio ? "audio/mpeg" : "text/html; charset=utf-8",
      "Content-Length": part ? part.end - part.start + 1 : size,
    });
    if (req.method === "HEAD") return res.end();
    await pipeline(handle.createReadStream(part), res);
  } finally {
    await handle.close();
  }
}

export function privateServer(site: PrivateSite, host: string, login: string) {
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    if (!login || req.headers.host !== host || req.headers["tailscale-user-login"] !== login)
      return res.writeHead(403).end();
    if (req.method !== "GET" && req.method !== "HEAD")
      return res.writeHead(405, { Allow: "GET, HEAD" }).end();
    const path = req.url?.split("?")[0];
    if (path === "/healthz") return res.writeHead(204).end();
    return serveFile(site, path ?? "", req, res);
  }
  return createServer((req, res) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(404).end();
      else res.destroy();
    });
  });
}

async function status(args: string[], signal: AbortSignal) {
  const { stdout } = await promisify(execFile)("tailscale", [...args, "status", "--json"], {
    signal,
    env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined },
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function servePrivate(
  site: PrivateSite,
  host: string,
  signal: AbortSignal,
  setOrigin: (origin?: string) => void,
) {
  const node = await status([], signal);
  const login = node.User?.[node.Self?.UserID]?.LoginName;
  if (
    node.BackendState !== "Running" ||
    !login ||
    node.Self?.DNSName !== host + "." ||
    !node.CertDomains?.includes(host) ||
    node.Self.Tags?.length
  )
    throw new Error("请检查 Tailscale 连接、本机域名与 HTTPS 设置");
  const config = await status(["serve"], signal);
  if (
    [config, ...Object.values<typeof config>(config.Foreground ?? {})].some(
      (item) => item.TCP?.["443"] || item.Web?.[host + ":443"] || item.AllowFunnel?.[host + ":443"],
    )
  )
    throw new Error("Tailscale 的 HTTPS 443 已在使用");
  signal.throwIfAborted();
  const server = privateServer(site, host, login);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("本机网页服务启动失败");
    const proxy = "http://127.0.0.1:" + address.port;
    // macOS 的 tailscale 命令可能是启动另一个进程的 shell 脚本。
    const child = spawn("tailscale", ["serve", "--https=443", proxy], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined },
      detached: true,
      stdio: "ignore",
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const stopped = new AbortController();
    child.once("error", () => stopped.abort());
    child.once("exit", () => stopped.abort());
    const done = AbortSignal.any([signal, stopped.signal]);
    const origin = "https://" + host;
    try {
      for (let i = 0; i < 20; i++) {
        await sleep(150, undefined, { signal: done });
        const current = await status(["serve"], done);
        const active = Object.values<typeof current>(current.Foreground ?? {}).some(
          (item) => item.Web?.[host + ":443"]?.Handlers?.["/"]?.Proxy === proxy,
        );
        if (active) break;
        if (i === 19) throw new Error("Tailscale Serve 未就绪");
      }
      while (!done.aborted) {
        const response = await fetch(origin + "/healthz", {
          method: "HEAD",
          redirect: "error",
          signal: AbortSignal.any([done, AbortSignal.timeout(60000)]),
        }).catch(() => undefined);
        setOrigin(response?.status === 204 ? origin : undefined);
        await sleep(response?.status === 204 ? 30000 : 5000, undefined, { signal: done });
      }
    } finally {
      setOrigin();
      if (child.pid && !stopped.signal.aborted) {
        try {
          process.kill(-child.pid, "SIGINT");
        } catch {
          /* 已退出 */
        }
      }
      await closed;
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
