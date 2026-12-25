import childProcess from 'node:child_process';

export class MailError extends Error { }
export function credential(service: string, account: string) {
  try {
    const value = childProcess.execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'aoa.mail.' + service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (value) return value;
  } catch { /* 不传递钥匙串的诊断内容 */ }
  throw new MailError('无法读取 ' + service + ' 授权，请检查 macOS 钥匙串');
}

export function configured(provider: string, account: string) {
  if (!['qq', 'outlook', 'gmail'].includes(provider)) return { read: false, send: false };
  function value(mode: 'read' | 'send') {
    try {
      const raw = credential(provider + '.' + mode, account);
      if (provider === 'qq') return /^[a-zA-Z0-9]{12,32}$/.test(raw) ? raw : '';
      if (!raw.startsWith('{')) return !/\s/.test(raw) ? raw : '';
      const config = JSON.parse(raw);
      return config.client_id && typeof config.refresh_token === 'string' ? config.refresh_token : '';
    } catch { return ''; }
  }
  const read = value('read');
  const send = value('send');
  return { read: !!read, send: !!send && send !== read };
}
