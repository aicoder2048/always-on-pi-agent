import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { WebAction, WebApp } from "./app.ts";
import type { webActions } from "../../runtime/web-actions.ts";
import { serveFile } from "./index.ts";
import { client } from "./client.ts";

export async function launchBrowser(url: string) {
  await promisify(execFile)(process.platform === "darwin" ? "open" : "xdg-open", [url], {
    timeout: 5000,
    env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined },
  });
}

const secret = () => randomBytes(32).toString("base64url");
const validId = /^[\w-]{1,80}$/;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function operation(value: Record<string, unknown>): value is WebAction & { app: string } {
  return (
    typeof value.action === "string" &&
    validId.test(value.action) &&
    typeof value.requestId === "string" &&
    validId.test(value.requestId) &&
    typeof value.objectId === "string" &&
    value.objectId.length > 0 &&
    value.objectId.length <= 512 &&
    typeof value.app === "string" &&
    record(value.args)
  );
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!record(data)) throw new Error();
  return data;
}

type Scope = {
  path: string;
  cookie: string;
  tickets: Map<string, number>;
};

export function localWeb(
  resolve: (app: string) => WebApp | undefined,
  actions: ReturnType<typeof webActions>,
) {
  const scopes = new Map<string, Scope>();
  let host = "";
  let listening: Promise<void> | undefined;
  let closed = false;

  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const nonce = randomBytes(16).toString("base64");
    const archive = req.url?.includes("/archive/");
    const scripts = archive ? "'unsafe-inline'" : "'nonce-" + nonce + "'";
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src " +
        scripts +
        "; style-src 'unsafe-inline'; connect-src " +
        (archive ? "'none'" : "'self'") +
        "; media-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
    );
    const deny = () => res.writeHead(403).end();
    const json = (value: unknown, code = 200) =>
      res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const url = req.url ?? "";
    const app = url.split("/")[1];
    const scope = scopes.get(app);
    if (closed || !scope || !url.startsWith(scope.path) || req.headers.host !== host) return deny();
    const route = url.slice(scope.path.length);
    const post = req.method === "POST";
    if ((post || req.headers.origin) && req.headers.origin !== "http://" + host) return deny();
    if (post && req.headers["content-type"] !== "application/json") return deny();
    if (req.method === "GET" && route === "") {
      const web = resolve(app);
      if (!web) return deny();
      return res
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(
          web.page
            .replace("</head>", () => '<link rel="icon" href="data:,">' + client + "</head>")
            .replaceAll("<script>", '<script nonce="' + nonce + '">'),
        );
    }
    if (post && route === "session") {
      const { ticket } = await body(req);
      if (
        closed ||
        !resolve(app) ||
        typeof ticket !== "string" ||
        (scope.tickets.get(ticket) ?? 0) <= Date.now()
      )
        return deny();
      scope.tickets.delete(ticket);
      res.setHeader("Set-Cookie", scope.cookie + "; HttpOnly; SameSite=Strict; Path=" + scope.path);
      return json({ ok: true });
    }
    if (!req.headers.cookie?.split(/; */).includes(scope.cookie)) return deny();
    if (post && route === "action") {
      const data = await body(req);
      const web = !closed && resolve(app);
      if (!web || !operation(data) || data.app !== app) return deny();
      try {
        return json({ ok: true, message: actions.apply(app, web, data) });
      } catch (error) {
        const message =
          error instanceof Error && !("code" in error) ? error.message : "操作失败，请核对当前状态。";
        return json({ ok: false, message }, 409);
      }
    }
    const web = resolve(app);
    if (!web) return deny();
    const state = /^state(?:\?request=([\w-]{1,80}))?$/.exec(route);
    if (state && req.method === "GET") {
      return json({ state: web.snapshot(), message: state[1] && actions.result(app, state[1]) });
    }
    const read = /^read\/([a-z][a-z0-9-]{0,63})\/([1-9]\d{0,14})$/.exec(route);
    if (read && req.method === "GET" && web.read) {
      const value = web.read(read[1], read[2]);
      if (value !== undefined) return json(value);
    }
    if (web.archive && route.startsWith("archive/") && ["HEAD", "GET"].includes(req.method!))
      return serveFile(web.archive, route.slice("archive".length).split("?")[0], req, res);
    return res.writeHead(404).end();
  }
  const server = createServer({ requestTimeout: 10000 }, (req, res) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(req.method === "POST" ? 400 : 404).end();
      else res.destroy();
    });
  });
  async function listen() {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("本机网页启动失败。");
    host = "127.0.0.1:" + address.port;
  }
  return {
    async open(app: string) {
      if (closed || !/^[a-z][a-z0-9_]*$/.test(app) || !resolve(app)) throw new Error("应用网页不可用。");
      await (listening ??= listen());
      if (closed) throw new Error("青鸟已退出。");
      let scope = scopes.get(app);
      if (!scope) {
        scope = { path: "/" + app + "/" + secret() + "/", cookie: "aoa=" + secret(), tickets: new Map() };
        scopes.set(app, scope);
      }
      for (const [key, expires] of scope.tickets) if (expires <= Date.now()) scope.tickets.delete(key);
      const ticket = secret();
      scope.tickets.set(ticket, Date.now() + 60000);
      return "http://" + host + scope.path + "#" + ticket;
    },
    async close() {
      closed = true;
      scopes.clear();
      await listening?.catch(() => {});
      server.close();
      server.closeAllConnections();
    },
  };
}
