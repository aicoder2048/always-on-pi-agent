import { mailPreview as preview, mailClean as clean, mailLine as line, type MailMessage as Message, type MailDraft as Draft } from '../../runtime/app-api.ts';
export { mailAddress as address, mailReference as reference, type MailAccount as Account } from '../../runtime/app-api.ts';
export { clean, preview, line, type Message, type Draft };
export const heading = (m: Message) => `#${m.id} ${m.account} ← ${m.from}\n${m.subject}`;
export const digestGroups = ['重要紧急', '需要回复或处理', '普通通知', '广告订阅'];
const action = /请|确认|提交|回复|支付|please|reply|confirm|submit|action required/i;
const deadline = /截止|最晚|之前|到期|deadline|due|\bby\b|\d{1,2}月\d+日|\d{4}-\d\d-\d\d/i;
export function digestGroup(m: Message) {
  const text = m.subject + '\n' + m.body;
  return /紧急|立即|逾期|安全警报|urgent|asap|today|今天/i.test(text) ? 0 :
    /退订|优惠|促销|unsubscribe|newsletter/i.test(text) ? 3 : action.test(text) || deadline.test(text) ? 1 : 2;
}
export function digest(messages: Message[]) {
  const bins = digestGroups.map(() => [] as string[]);
  for (const m of messages) {
    const text = m.subject + '\n' + m.body;
    const parts = text.split(/[。！？\n]|\.\s+/).map(s => s.trim()).filter(Boolean);
    const todo = parts.find(s => action.test(s));
    const due = parts.find(s => deadline.test(s));
    const group = digestGroup(m);
    bins[group].push(`${heading(m)}\n重点：${line(m.body).slice(0, 140) || '未提取到文本'}` +
      (todo ? `\n待办：${todo.slice(0, 120)}` : '') + (due ? `\n截止线索：${due.slice(0, 120)}` : ''));
  }
  return bins.flatMap((items, i) => items.length ? ['【' + digestGroups[i] + '】', ...items] : []).join('\n');
}
export function localPreview(d: Draft) {
  return preview(d) + (d.state === '草稿' ? `\n\nEdit：在 Telegram 管理私聊用 /mail edit ${d.id} 修改要求。` : '');
}
export function compose(m: Message, instruction: string): Draft {
  const cn = /\p{Script=Han}/u.test((m.subject + m.body).replace(/\[(链接|数字)?已隐藏\]/g, ''));
  const prompts = [
    [/^(?:请|帮我)?(?:表示)?(?:致谢|感谢|道谢)$/, '谢谢您的来信！', 'Thank you for your message.'],
    [/^(?:请|帮我)?确认收到$/, '已收到，谢谢！', 'Received, thank you.'],
    [/^(?:请|帮我)?(?:礼貌地?)?(?:婉拒|拒绝)$/, '谢谢您的来信。很抱歉，这次我无法接受。感谢您的理解。',
      'Thank you for reaching out. Unfortunately, I have to decline this time. I appreciate your understanding.'],
  ] as const;
  const prompt = prompts.find(([pattern]) => pattern.test(instruction));
  const answer = prompt ? prompt[cn ? 1 : 2] : instruction;
  return {
    id: m.id, version: crypto.randomUUID(), account: m.account, to: m.to, reference: m.reference, thread: m.thread,
    subject: /^re:/i.test(m.subject) ? m.subject : 'Re: ' + m.subject, body: answer, state: '草稿'
  };
}
