import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// 管理私聊的动态验证码，算法是验证器通用的 TOTP（RFC 6238）。
// 密钥只在电脑的终端里显示。它在 context/ 里，不进 Git，做应用的 worker 也读不到。

const path = "context/apps/app_builder/code.json";
/** 连错几次锁住，锁多久。 */
const tries = 5;
const locked = 60 * 60_000;
const period = 30_000;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** `used` 是用过的最后一个时段，同一个码不能用两次。 */
type State = { secret: string; used: number; wrong: number; until: number };

function read(): State {
  const state = JSON.parse(readFileSync(path, "utf8"));
  if (!state || typeof state.secret !== "string" || !/^[A-Z2-7]{32}$/.test(state.secret) ||
      !Number.isSafeInteger(state.used) || state.used < -1 ||
      !Number.isSafeInteger(state.wrong) || state.wrong < 0 || state.wrong >= tries ||
      !Number.isSafeInteger(state.until) || state.until < 0) throw Error("验证器状态无效");
  return state;
}

export function verifierStatus() {
  if (!hasCode()) return { bound: false, available: false };
  try {
    const state = read();
    return { bound: true, available: Date.now() >= state.until };
  } catch {
    return { bound: true, available: false };
  }
}
function save(state: State) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

export const newSecret = () => Array.from(randomBytes(32), (byte) => alphabet[byte % 32]).join("");
export function codeAt(secret: string, step: number) {
  const bits = [...secret].map((letter) => alphabet.indexOf(letter).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac("sha1", key).update(counter).digest();
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** 码属于哪个时段。手机和电脑的钟可以差一个时段。 */
export function stepOf(secret: string, code: string, now: number) {
  const current = Math.floor(now / period);
  return [current, current - 1, current + 1].find(
    (step) => code.length === 6 && timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code)),
  );
}

export const hasCode = () => existsSync(path);
/** 换成新的密钥，旧的作废，也解开锁。 */
export const setSecret = (secret: string, used: number) => save({ secret, used, wrong: 0, until: 0 });

/** 核对验证码，对了就作废。不对时返回原因，`again` 表示还能再试。 */
export function redeem(code: string, now = Date.now()): { reason: string; again: boolean } | undefined {
  const state = read();
  if (now < state.until)
    return { reason: `验证码连错 ${tries} 次，先锁住了。${Math.ceil((state.until - now) / 60_000)} 分钟后再点一次卡片上的按钮。`, again: false };
  const step = /^\d{6}$/.test(code) ? stepOf(state.secret, code, now) : undefined;
  if (step !== undefined && step <= state.used) return { reason: "这个验证码用过了，等验证器换下一个再发。", again: true };
  if (step !== undefined) {
    save({ ...state, used: step, wrong: 0, until: 0 });
    return;
  }
  const wrong = state.wrong + 1;
  const full = wrong >= tries;
  save({ ...state, wrong: full ? 0 : wrong, until: full ? now + locked : 0 });
  return full
    ? { reason: `验证码连错 ${tries} 次，锁 1 小时。`, again: false }
    : { reason: `验证码不对，还能试 ${tries - wrong} 次。`, again: true };
}
