import type { AppApi, AppTelegramAction, AppTelegramReply, Receiver } from '../../runtime/app-api.ts';
import { review } from './replies.ts';

function reply({ text, buttons = [], authorization }: AppTelegramReply) {
  const entities = [];
  for (const match of text.matchAll(/^#(\d+)｜[^\n]+/gm)) {
    if (buttons.some(b => b.action === 'view' && b.text === '#' + match[1]))
      entities.push({ type: 'bold', offset: match.index, length: match[0].length });
  }
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2).map(({ action, text, args = '' }) => ({
      text, callback_data: action === 'reply' && args.startsWith('auth ') ? `mail:authorize:${args.slice(5)}` : `app:mail.${action}:${args}`,
    })));
  }
  return { authorization, managed: true, kind: 'rich', job: null, body: JSON.stringify({ text, entities: entities.length ? entities : undefined, reply_markup: rows.length ? { inline_keyboard: rows } : undefined }) };
}

export type MailAction = Omit<AppTelegramAction, 'run'> & {
  run(args: string, api: AppApi, binding?: string): AppTelegramReply;
};
export function receiver(api: AppApi, actions: MailAction[], signal: AbortSignal): Receiver {
  return {
    app: 'mail',
    actions: actions.map(({ id, subcommand, description, risk }) => ({
      id: 'mail.' + id, app: 'mail', slash: subcommand ? '/mail ' + subcommand : '/mail',
      scope: 'manager', typed: true, risk: risk ?? 'read', description,
      menuCommand: subcommand ? undefined : { command: 'mail', description },
    })),
    accept({ manager, binding, text, key }) {
      if (!manager || !/^\/mail(?: |$)/.test(text)) return;
      const input = text.slice(5).trim();
      // 主动推送的按钮由宿主转成命令，只接受来自按钮的事件。
      const auth = /^reply auth (\S+)$/.exec(input);
      if (auth) return key.startsWith(binding + ':cb:') ? reply(review(api, binding, auth[1], signal)) : reply({ text: '请使用草稿上的授权发送按钮。' });
      const op = input.split(' ')[0];
      const action = actions.find(a => a.subcommand === op) ?? actions[0];
      return reply(action.run(input.slice(op.length).trim(), api, binding));
    },
    acceptCallback({ manager, binding, data, messageId }) {
      const match = /^mail:(send|authorize):([^:]+)$/.exec(data);
      if (!manager || !match || !messageId) return;
      const result = match[1] === 'authorize' ? review(api, binding, match[2], signal) : { text: '旧预览已失效，请重新查看。' };
      return { ...reply(result), editMessageId: result.buttons ? messageId : undefined };
    },
    scheduled: () => [], finished: () => false,
    message: ({ manager, kind, body }) => manager && kind === 'rich' ? JSON.parse(body) : false,
  };
}
