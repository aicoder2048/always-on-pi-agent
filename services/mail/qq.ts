import tls from 'node:tls';
import { credential, MailError } from './security.ts';
import { inWindow, type Window, letter, type Account, type Draft, type Letter } from './messages.ts';

async function session<T>(a: Account, send: boolean, signal: AbortSignal, work: (command: (s: string) => Promise<string>) => Promise<T>) {
  const code = credential(send ? 'qq.send' : 'qq.read', a.address);
  if (!/^[a-zA-Z0-9]{12,32}$/.test(code)) throw new MailError('请配置 QQ 专用授权码');
  const host = send ? 'smtp.qq.com' : 'imap.qq.com';
  signal.throwIfAborted();
  const socket = tls.connect({ host, servername: host, port: send ? 465 : 993 });
  const abort = () => socket.destroy();
  signal.addEventListener('abort', abort, { once: true });
  const input = socket[Symbol.asyncIterator]();
  let buffer = '';
  async function take(n?: number) {
    while (n === undefined ? !buffer.includes('\r\n') : buffer.length < n) {
      const data = await input.next();
      if (data.done) throw new MailError('QQ 邮箱断开连接');
      buffer += data.value.toString('latin1');
      if (buffer.length > 2000000) throw new MailError('邮件过大');
    }
    const size = n ?? buffer.indexOf('\r\n') + 2;
    const value = buffer.slice(0, size);
    buffer = buffer.slice(size);
    return value;
  }
  let seq = 0;
  async function command(s: string) {
    const tag = 'A' + (++seq);
    socket.write((send ? '' : tag + ' ') + s + '\r\n');
    let result = '';
    for (; ;) {
      const line = await take();
      if (send) {
        if (!/^[23]\d\d[- ]/.test(line)) throw new MailError('QQ 拒绝发送');
        if (line[3] === ' ') return line;
      } else if (line.startsWith(tag + ' ')) {
        if (!line.startsWith(tag + ' OK')) throw new MailError('QQ 拒绝读取，请检查 IMAP 服务和授权码');
        return result;
      } else {
        const count = /\{(\d+)\}\r\n$/.exec(line);
        result += count ? await take(Number(count[1])) : line;
        if (result.length > 2000000) throw new MailError('邮件过大');
      }
    }
  }
  try {
    const greeting = await take();
    if (send) {
      if (!greeting.startsWith('220 ')) throw new MailError('SMTP 不可用');
      await command('EHLO localhost');
      if (!(await command('AUTH LOGIN')).startsWith('334 ')) throw new MailError('QQ 不支持当前授权方式');
      if (!(await command(Buffer.from(a.address).toString('base64'))).startsWith('334 ')) throw new MailError('QQ 未接受邮箱地址');
      const ok = await command(Buffer.from(code).toString('base64'));
      if (!ok.startsWith('235 ')) throw new MailError('QQ 发信授权失败');
    } else {
      if (!greeting.startsWith('* OK')) throw new MailError('IMAP 不可用');
      await command(`LOGIN "${a.address}" "${code}"`);
    }
    return await work(command);
  } finally { signal.removeEventListener('abort', abort); socket.destroy(); }
}
function decode(data: string, encoding: string, charset: string) {
  const bytes = /^(b|base64)$/i.test(encoding) ? Buffer.from(data, 'base64') :
    Buffer.from(/^(q|quoted-printable)$/i.test(encoding) ? data.replace(/=\r\n/g, '').replace(/=([\da-f]{2})/gi, (_, s) => String.fromCharCode(parseInt(s, 16))) : data, 'latin1');
  try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString(); }
}
function parse(raw: string, depth = 0): { header: (key: string) => string; body: string } {
  const cut = raw.indexOf('\r\n\r\n');
  const headers = raw.slice(0, cut).replace(/\r\n[ \t]+/g, ' ');
  const field = (key: string) => new RegExp('^' + key + ': *([^\\r\\n]+)', 'im').exec(headers)?.[1].trim() ?? '';
  const header = (key: string) => field(key).replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, e, s) => decode(e.toLowerCase() === 'q' ? s.replaceAll('_', ' ') : s, e, cs));
  const content = raw.slice(cut + 4);
  const type = field('Content-Type') || 'text/plain';
  let body = '';
  if (cut >= 0 && depth < 5 && !/attachment/i.test(field('Content-Disposition')) && !/name=/i.test(type)) {
    const boundary = /boundary="?([^";\s]+)/i.exec(type)?.[1];
    if (/^multipart\//i.test(type) && boundary) {
      for (const part of content.split('--' + boundary).slice(1, 25)) {
        if (part.startsWith('--')) break;
        body = parse(part.trimStart(), depth + 1).body;
        if (body) break;
      }
    } else if (/^text\/plain/i.test(type)) body = decode(content, field('Content-Transfer-Encoding'), /charset="?([\w-]+)/i.exec(type)?.[1] ?? 'utf-8');
  }
  return { header, body };
}
export function readQQ(a: Account, seen: Set<string>, signal: AbortSignal, range?: Window) {
  return session(a, false, signal, async command => {
    const info = await command('EXAMINE INBOX');
    const epoch = /UIDVALIDITY (\d+)/.exec(info)?.[1];
    // IMAP SINCE 只按服务器日历日筛选，多取一天，再按 INTERNALDATE 精确比较。
    const since = range && new Date(range.start - 86400000).toUTCString().slice(5, 16).replaceAll(' ', '-');
    const search = await command(since ? 'UID SEARCH SINCE ' + since : 'UID SEARCH ALL');
    const ids = /^\* SEARCH([^\r\n]*)/m.exec(search)?.[1];
    if (!epoch || ids === undefined) throw new MailError('QQ 未返回邮件清单');
    const items: Letter[] = [];
    for (const id of (ids.match(/\d+/g) ?? []).reverse()) {
      const remote = epoch + ':' + id;
      if (range) {
        if (seen.has(remote)) continue;
        const meta = await command('UID FETCH ' + id + ' (INTERNALDATE)');
        const date = /INTERNALDATE "([^"\r\n]+)"/i.exec(meta)?.[1];
        if (!date) throw new MailError('QQ 未返回收信时间');
        if (!inWindow(Date.parse(date.replace(/(\d+)-(\w+)-(\d+)/, '$1 $2 $3')), range)) continue;
      } else if (seen.has(remote) || items.length >= (seen.size ? 100 : 25)) break;
      const raw = await command('UID FETCH ' + id + ' (BODY.PEEK[]<0.262144>)');
      if (!raw.includes('\r\n\r\n')) throw new MailError('QQ 未返回正文');
      const { header, body } = parse(raw);
      const from = header('From');
      const reply = header('Reply-To') || from;
      const to = /^[^<>,]*<([^<>]+)>$/.exec(reply)?.[1] ?? reply;
      items.push(letter({ remote, thread: remote, reference: header('Message-ID'), from, to, subject: header('Subject'), body }));
    }
    return items;
  });
}
export function sendQQ(a: Account, d: Draft, message: string, signal: AbortSignal, claim: () => void) {
  return session(a, true, signal, async command => {
    await command(`MAIL FROM:<${a.address}>`);
    await command(`RCPT TO:<${d.to}>`);
    if (!(await command('DATA')).startsWith('354 ')) throw new MailError('QQ 拒绝正文');
    signal.throwIfAborted();
    claim();
    if (!(await command(message + '\r\n.')).startsWith('250 ')) throw new MailError('QQ 未确认发送');
  });
}
