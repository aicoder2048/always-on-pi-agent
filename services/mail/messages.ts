import { createHash } from "node:crypto";
export type Window = { start: number; end: number };
export function inWindow(received: number, range: Window) {
  if (!Number.isFinite(received)) throw new Error('缺少收信时间');
  return received >= range.start && received <= range.end;
}
export type Account = { address: string; provider: 'gmail' | 'outlook' | 'qq'; status: string; sending: boolean; generation: string };
export type Letter = {
  remote: string; thread: string; reference: string; from: string; to: string; subject: string; body: string;
};
export type Message = Letter & { id: string; account: string };
export type Draft = {
  id: string; version: string; account: string; to: string; subject: string; body: string;
  reference: string; thread: string;
  state: '草稿' | '待投递' | '请核对已发送邮箱' | '已提交';
  confirmedUntil?: number;
  verifiedAt?: number;
  review?: { token: string; binding: string; snapshot: string; until: number; phase: 'card' | 'waiting' };
  rewrite?: { instruction: string; binding?: string };
  telegram?: boolean;
};
export const address = /^[a-z0-9_+.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
export const reference = /^<[^<>\s\x00-\x1f]+@[^<>\s\x00-\x1f]+>$/;
export function clean(text: string) {
  return text.replace(/\r\n/g, '\n').replace(/[\p{Cf}\x00-\x09\x0b-\x1f\x7f-\x9f]/gu, ' ')
    .replace(/\b(?:Bearer\s+|ya29\.|eyJ)[\w.+/=_-]+/gi, '[已隐藏]')
    .replace(/(?:验证码|授权码|动态码|密码|访问令牌|密钥|password|passcode|verification code|token|secret)\s*[:：=]?\s*[a-z0-9_+./=-]{4,}/gi, '[已隐藏]')
    .replace(/\b[A-Z2-7]{32}\b/g, '[已隐藏]').replace(/\b\d{6,8}\b/g, '[数字已隐藏]').replace(/https?:\/\/\S+/gi, '[链接已隐藏]').trim();
}
export const line = (s: string) => clean(s).replace(/\s+/g, ' ').slice(0, 300);
export function letter(m: Letter): Letter {
  return {
    ...m, from: line(m.from), subject: line(m.subject) || '无主题', body: clean(m.body.slice(0, 60000)),
    to: m.to.length <= 254 && address.test(m.to) ? m.to : '',
    reference: m.reference.length <= 512 && reference.test(m.reference) ? m.reference : ''
  };
}
function list(value: unknown, key: 'address' | 'name') {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  return items.map(item => {
    const text = typeof item === 'string' ? item : item?.[key];
    return typeof text === 'string' && text ? clean(text) : '无法识别，请在邮箱核对';
  }).join('、') || '无';
}

export function preview(d: Draft) {
  if ('cc' in d || 'bcc' in d || 'attachments' in d) {
    const extra = d as Draft & { cc?: unknown; bcc?: unknown; attachments?: unknown };
    return [`#${d.id} · 此草稿包含不支持的抄送、密送或附件，不能发送。请在邮箱中核对。`,
      '发件：' + d.account, '收件：' + d.to, '抄送：' + list(extra.cc, 'address'), '密送：' + list(extra.bcc, 'address'),
      '主题：' + d.subject, '附件：' + list(extra.attachments, 'name'), '正文：', d.body].join('\n');
  }
  return `#${d.id} · ${d.state}\n发件：${d.account}\n收件：${d.to}（无抄送或密送）\n主题：${d.subject}\n附件：无\n正文：\n${d.body}`;
}

export function supported(d: Draft) {
  return !('cc' in d || 'bcc' in d || 'attachments' in d) &&
    [d.id, d.version, d.account, d.to, d.subject, d.body, d.reference, d.thread].every(v => typeof v === 'string') &&
    /^\d+$/.test(d.id) && !!d.version && address.test(d.account) && address.test(d.to) && reference.test(d.reference) &&
    !!d.body && clean(d.body) === d.body && !!d.subject && !/[\r\n\p{Cf}\p{Cc}]/u.test(d.subject) && preview(d).length <= 3800;
}

export function deliveryKey(d: Draft) {
  return 'attempt:' + createHash('sha256').update(JSON.stringify([d.account, d.reference])).digest('hex');
}
export function fingerprint(a: Account | undefined, { review, ...draft }: Draft) {
  return createHash('sha256').update(JSON.stringify([a?.provider, a?.generation, draft])).digest('hex');
}
