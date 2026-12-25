import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** sandbox-exec 的规则。后写的优先，路径按解析链接后的真实路径匹配。 */
function profile(formal: string, cwd: string, writable: string[]) {
  // SBPL 字符串的转义写法与 JSON 相同。
  const paths = (list: string[]) => list.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");
  return [
    "(version 1)(allow default)(deny file-write*)",
    '(deny process-exec (literal "/usr/bin/security"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd"))',
    `(allow file-write* ${paths(["/dev", cwd, ...writable])})`,
    // 能改 .git 就能借 git 配置让外面的 git 执行代码。cwd 本身也不许改名，否则可以整个搬走再改。
    `(deny file-write* (literal ${JSON.stringify(cwd)}) ${paths([join(cwd, ".git")])})`,
    `(deny file-read* ${paths([join(formal, "context"), join(realpathSync(homedir()), ".ssh"), join(realpathSync(homedir()), "Library/Keychains")])})`,
  ].join("\n");
}

export type Sandbox = {
  /** 正式目录。它的 context/ 读不到。 */
  formal: string;
  /** 工作目录，可写，其中的 .git 除外。 */
  cwd: string;
  /** 子进程的 TMPDIR，可写。 */
  tmp: string;
  /** 另外可写的路径。以上路径都须是真实路径。 */
  writable?: string[];
  log: string;
  signal: AbortSignal;
  timeoutMs: number;
};

/** 在沙箱里运行命令，输出写入日志。返回是否成功，以及退出情况和日志尾部。 */
export async function run(command: string[], options: Sandbox): Promise<{ ok: boolean; detail: string }> {
  const { formal, cwd, tmp, writable = [], log, signal, timeoutMs } = options;
  signal.throwIfAborted();
  // 继承到 NODE_TEST_CONTEXT 的 node --test 会跳过测试并返回成功。
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("AOA_") && !["TELEGRAM_BOT_TOKEN", "NODE_TEST_CONTEXT"].includes(name),
    ),
  );
  // 直接写文件。用管道的话，残留的孙进程会让它一直不关闭。
  const fd = openSync(log, "w+", 0o600);
  try {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile(formal, cwd, [tmp, ...writable]), ...command], {
      cwd,
      env: { ...env, TMPDIR: tmp },
      stdio: ["ignore", fd, fd],
      detached: true,
    });
    const kill = (name: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, name);
      } catch {
        // 整组已经退出。
      }
    };
    // Pi 的 bash 工具另起进程组，只有 Pi 收到 SIGTERM 才会清理它们，所以先发 SIGTERM。
    let force: NodeJS.Timeout | undefined;
    const stop = () => {
      kill("SIGTERM");
      force ??= setTimeout(kill, 2000, "SIGKILL");
    };
    let late = false;
    const timeout = setTimeout(() => {
      late = true;
      stop();
    }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    let code: number | null;
    try {
      [code] = await once(child, "exit");
    } finally {
      clearTimeout(timeout);
      clearTimeout(force);
      signal.removeEventListener("abort", stop);
      kill("SIGKILL");
    }
    signal.throwIfAborted();
    const tail = Buffer.alloc(Math.min(fstatSync(fd).size, 3000));
    readSync(fd, tail, 0, tail.length, fstatSync(fd).size - tail.length);
    const state = late ? `超时（${timeoutMs / 1000} 秒）` : `退出码 ${code}`;
    return { ok: !late && code === 0, detail: `${command[0]} ${state}\n${tail.toString().trim()}`.trim() };
  } finally {
    closeSync(fd);
  }
}
