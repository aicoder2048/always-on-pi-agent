import { credential, MailError } from './security.ts';
import { inWindow, letter, type Account, type Draft, type Letter, type Window } from './messages.ts';
import { readQQ, sendQQ } from './qq.ts';

const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const graph = 'https://graph.microsoft.com/v1.0/me';
async function request(url: string, init: RequestInit) {
  const res = await fetch(url, { ...init, redirect: 'error' });
  if (!res.ok) throw new MailError([400, 401, 403].includes(res.status) ? '授权失效、权限不足或请求被拒绝' : '服务商返回 ' + res.status);
  return res;
}
async function authorize(a: Account, mode: 'read' | 'send', signal: AbortSignal) {
  const google = a.provider === 'gmail';
  const raw = credential(a.provider + '.' + mode, a.address);
  let token = raw;
  if (raw.startsWith('{')) {
    const { client_id, client_secret, refresh_token } = JSON.parse(raw);
    if (!client_id || !refresh_token) throw new MailError('OAuth 配置不完整');
    const body = new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token });
    if (client_secret) body.set('client_secret', client_secret);
    const response = await request(google ? 'https://oauth2.googleapis.com/token' : 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      { method: 'POST', body, signal });
    token = (await response.json()).access_token;
  }
  if (!token || /\s/.test(token)) throw new MailError('请更新 OAuth 授权');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: 'outlook.body-content-type="text"' };
  const get = async (url: string) => (await request(url, { signal, headers })).json();
  const profile = await get(google ? 'https://www.googleapis.com/oauth2/v2/userinfo' : graph + '?$select=mail,userPrincipalName');
  const email = google ? profile.email : profile.mail || profile.userPrincipalName;
  if (email?.toLowerCase() !== a.address) throw new MailError('授权与邮箱地址不一致');
  return { get, headers };
}
type Part = { mimeType: string; filename?: string; body?: { data?: string }; parts?: Part[] };
function plain(p: Part): string {
  if (p.filename) return '';
  if (p.mimeType === 'text/plain' && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString();
  return p.parts?.map(plain).filter(Boolean).join('\n') || '';
}
export function recipient(s: string) {
  return /^([^<>,]*<([^<>]+)>|[^<>,]+)$/.exec(s)?.[2] ?? s;
}
export async function scan(a: Account, seen: Set<string>, signal: AbortSignal, range?: Window): Promise<Letter[]> {
  if (a.provider === 'qq') return readQQ(a, seen, signal, range);
  const { get } = await authorize(a, 'read', signal);
  const result: Letter[] = [];
  if (a.provider === 'gmail') {
    const query = range ? '&q=' + encodeURIComponent(`after:${Math.floor(range.start / 1000) - 1} before:${Math.floor(range.end / 1000) + 1}`) : '';
    let page = '';
    do {
      const data = await get(gmail + '/messages?labelIds=INBOX&maxResults=25' + query + page);
      for (const item of data.messages ?? []) {
        if (seen.has(item.id)) {
          if (range) continue;
          return result;
        }
        const m = await get(gmail + '/messages/' + encodeURIComponent(item.id) + '?format=full');
        if (range && !inWindow(Number(m.internalDate || NaN), range)) continue;
        const header = (key: string): string => m.payload.headers.find((h: { name: string }) => h.name.toLowerCase() === key)?.value ?? '';
        const from = header('from');
        result.push(letter({
          remote: m.id, thread: m.threadId, reference: header('message-id'), from,
          to: recipient(header('reply-to') || from), subject: header('subject'), body: plain(m.payload) || m.snippet || ''
        }));
      }
      page = data.nextPageToken ? '&pageToken=' + encodeURIComponent(data.nextPageToken) : '';
    } while (page && (range || seen.size && result.length < 100));
  } else {
    let url = graph + '/mailFolders/inbox/messages?$top=25&$orderby=receivedDateTime%20desc&$select=id,internetMessageId,conversationId,subject,from,replyTo,body';
    if (range) {
      const filter = `receivedDateTime ge ${new Date(range.start).toISOString()} and receivedDateTime le ${new Date(range.end).toISOString()}`;
      url += ',receivedDateTime&$filter=' + encodeURIComponent(filter);
    }
    do {
      const data = await get(url);
      for (const m of data.value) {
        if (range) {
          if (seen.has(m.id) || !inWindow(Date.parse(m.receivedDateTime), range)) continue;
        } else if (seen.has(m.id)) return result;
        const from = m.from?.emailAddress?.address ?? '';
        const name = m.from?.emailAddress?.name;
        result.push(letter({
          remote: m.id, thread: m.conversationId, reference: m.internetMessageId ?? '',
          from: name && from && name !== from ? `${name} <${from}>` : from || name || '',
          to: m.replyTo?.length ? m.replyTo.length === 1 ? m.replyTo[0].emailAddress.address : '' : from,
          subject: m.subject ?? '', body: m.body?.contentType?.toLowerCase() === 'text' ? m.body.content : ''
        }));
      }
      url = data['@odata.nextLink'];
      if (url && new URL(url).origin !== 'https://graph.microsoft.com') throw new MailError('分页地址无效');
    } while (url && (range || seen.size && result.length < 100));
  }
  return result;
}
function mime(d: Draft) {
  const subject = Array.from(d.subject.matchAll(/.{1,14}/gu), ([s]) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=').join('\r\n ');
  return [`From: ${d.account}`, `To: ${d.to}`, `Subject: ${subject}`, `In-Reply-To: ${d.reference}`, `References: ${d.reference}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
  Buffer.from(d.body).toString('base64').match(/.{1,76}/g)!.join('\r\n')].join('\r\n');
}
export async function deliver(a: Account, d: Draft, signal: AbortSignal, claim: () => void) {
  const message = mime(d);
  if (a.provider === 'qq') return sendQQ(a, d, message, signal, claim);
  const { headers } = await authorize(a, 'send', signal);
  signal.throwIfAborted();
  claim();
  if (a.provider === 'gmail') {
    const response = await request(gmail + '/messages/send', { signal, headers, method: 'POST', body: JSON.stringify({ threadId: d.thread, raw: Buffer.from(message).toString('base64url') }) });
    if (response.status !== 200 || !(await response.json()).id) throw new MailError('未确认发送');
  } else {
    const response = await request(graph + '/sendMail', { signal, headers: { ...headers, 'Content-Type': 'text/plain' }, method: 'POST', body: Buffer.from(message).toString('base64') });
    if (response.status !== 202) throw new MailError('未确认发送');
  }
}
