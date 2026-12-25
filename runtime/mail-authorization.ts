import type { DatabaseSync as DB } from "node:sqlite";
import { transaction } from "./db.ts";
import { deliver } from "../services/mail/provider.ts";
import { configured } from "../services/mail/security.ts";
import { deliveryKey, fingerprint, supported, type Account, type Draft, type Message } from "../services/mail/messages.ts";

export type MailCard = { token: string; snapshot: string; until: number; binding: string };

export function currentMail(db: DB, token: string, binding: string, phase: "card" | "waiting") {
  const get = (key: string) => db.prepare("SELECT value FROM app_records WHERE app='mail' AND key=?").get(key)?.value;
  const all: Draft[] = JSON.parse(String(get("drafts") ?? "[]"));
  const draft = all.find(d => d.state === "草稿" && d.review?.token === token);
  const review = draft?.review;
  if (!draft || !review || review.phase !== phase || (review.binding !== binding && !(phase === "card" && review.binding === "")) ||
      !Number.isSafeInteger(review.until) || review.until <= Date.now() || review.until > Date.now() + 120000 ||
      draft.rewrite || !supported(draft) || get(deliveryKey(draft)) !== undefined ||
      db.prepare("SELECT 1 FROM authorization_attempts WHERE delivery=?").get(deliveryKey(draft)) ||
      all.some(other => other.state === "待投递" && deliveryKey(other) === deliveryKey(draft))) return;
  const accounts: Account[] = JSON.parse(String(get("accounts") ?? "[]"));
  const account = accounts.find(a => a.address === draft.account);
  const messages: Message[] = JSON.parse(String(get("messages") ?? "[]"));
  const source = messages.find(m => m.id === draft.id);
  if (!source || !account?.generation || account.sending !== true || source.account !== draft.account || source.to !== draft.to ||
      source.reference !== draft.reference || source.thread !== draft.thread || fingerprint(account, draft) !== review.snapshot) return;
  return { account, draft, all, review };
}

export function checkedMail(db: DB, card: MailCard) {
  const found = currentMail(db, card.token, card.binding, "waiting");
  if (!found || found.review.snapshot !== card.snapshot || found.review.until !== card.until) return;
  const { read, send } = configured(found.account.provider, found.account.address);
  if (read && send && Date.now() < card.until) return found;
}

export const staleMail = "预览、权限或授权已失效，邮件未发送。请用 /mail confirm 编号 重新查看草稿。";

export async function finishMail(db: DB, card: MailCard, challenge: string, signal: AbortSignal) {
  const stale = { outcome: "invalidated", text: staleMail };
  let attempted = false;
  try {
    signal.throwIfAborted();
    const found = checkedMail(db, card);
    if (!found) return stale;
    const { account, draft } = found;
    const save = (all: Draft[]) =>
      db.prepare("UPDATE app_records SET value=? WHERE app='mail' AND key='drafts'").run(JSON.stringify(all));
    const recheckAndClaim = () => transaction(db, () => {
      signal.throwIfAborted();
      const latest = checkedMail(db, card);
      if (!latest) throw Error();
      db.prepare("INSERT INTO authorization_attempts VALUES(?,?)").run(deliveryKey(draft), challenge);
      db.prepare("INSERT INTO app_records VALUES('mail',?,?)").run(deliveryKey(draft), draft.version);
      latest.draft.state = "请核对已发送邮箱";
      delete latest.draft.review;
      save(latest.all);
      attempted = true;
    });
    await deliver(account, draft, AbortSignal.any([signal, AbortSignal.timeout(60000)]), recheckAndClaim);
    const all: Draft[] = JSON.parse(String(db.prepare("SELECT value FROM app_records WHERE app='mail' AND key='drafts'").get()?.value));
    const sent = all.find(d => d.version === draft.version && d.state === "请核对已发送邮箱");
    if (sent) {
      sent.state = "已提交";
      save(all);
    }
    return { outcome: "accepted", text: `✅ 邮件已发送（服务商已接受）\n收件人：${draft.to}\n主题：${draft.subject}\n发送时间：${new Date().toLocaleString("zh-CN")}` };
  } catch {
    return attempted ? { outcome: "unknown", text: "投递结果不确定，请核对已发送邮箱，不会自动重发。" } : stale;
  }
}
