import type { AppApi, AppTelegramReply } from '../../runtime/app-api.ts';
import { digestGroup, digestGroups, heading, line, type Message } from './messages.ts';

type Store = Pick<AppApi, 'get'>;
const briefGroups = ['需要处理', '值得关注', '普通通知', '广告订阅'];
const topics: [RegExp, string][] = [
  [/合同|协议|contract|agreement/i, '合同'], [/会议|meeting|conference/i, '会议'],
  [/发票|账单|invoice|billing/i, '账单'], [/支付|付款|payment/i, '付款'], [/订单|order\b/i, '订单'],
  [/快递|物流|parcel|shipment|delivery/i, '配送'], [/面试|interview/i, '面试'],
  [/报告|report/i, '报告'], [/项目|project/i, '项目'], [/日程|schedule|calendar/i, '日程'],
  [/退款|refund/i, '退款'], [/收据|receipt/i, '收据'], [/航班|flight/i, '航班'], [/作业|assignment/i, '作业'],
  [/预订|reservation|booking/i, '预订'], [/密码|password/i, '密码'], [/续费|renewal/i, '续费'],
  [/邀请|invitation/i, '邀请'], [/文件|document/i, '文件'], [/预算|budget/i, '预算'],
  [/安全|security|sign[- ]in|login/i, '账号安全'], [/申请|application/i, '申请'], [/预约|appointment/i, '预约'],
];
const requests: [RegExp, string, string][] = [
  [/回复|答复|\b(?:respond|reply)\b/i, '回复', '逐项回答来信中的问题，未确定的部分标明待核实'],
  [/确认|\bconfirm\b/i, '确认', '对照自己的记录，回复确认或指出差异'],
  [/提交|\bsubmit\b/i, '提交', '核对所需版本、格式和提交渠道，保留回执'],
  [/审批|\bapprove\b/i, '审批', '对照审批权限和申请明细，列出缺少的凭据'],
  [/签署|签字|\bsign\b(?! in)/i, '签署', '核对签署方、条款和最终版本再决定是否签署'],
  [/请付款|请支付|\bpay\b/i, '付款', '从官方渠道核对收款方、金额和账单号，不用邮件里的链接'],
  [/审核|审阅|\breview\b/i, '审阅', '对照上一版标出改动和需要澄清的条款'],
];
const date = /(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:\d{4}年)?\d{1,2}月\d{1,2}日|今天|明天|今晚|(?:本|下)?(?:周|星期)[一二三四五六日]|today|tomorrow|(?:next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,? \d{4})?)/i;
const time = /(?:上午|下午|晚上)?\d{1,2}(?::\d{2}|点(?:\d+分)?|\s?[ap]m)(?:\s?[ap]m)?(?:\s+(?:PST|PDT|UTC|GMT|EST|EDT))?/i;
const when = `(?:${date.source}(?:[ ,]*(?:at )?${time.source})?|${time.source})`;
const after = new RegExp(`(?:截止(?:时间|日期)?(?:为|至)?|最晚|\\b(?:deadline|due)(?: date)?(?: is| on| by)?|\\b(?:reply|submit|confirm|respond|pay|sign|complete|return|send)(?: [a-z]+){0,5} by)[:： ]*(${when})`, 'i');
const before = new RegExp(`(${when})\\s*(?:(?:之)?前(?:提交|回复|确认|完成|支付|付款|交付|发送)|截止|到期)`, 'i');
function deadline(text: string) {
  for (const s of text.split(/[。！？!?\n]|\.\s/)) {
    if (/无(?:明确)?截止|没有(?:明确)?截止|不限时|不是|并非|无需|不必|取消截止|\b(?:no|not|without)\b/i.test(s)) continue;
    const due = after.exec(s) ?? before.exec(s);
    if (due) return due[1];
  }
  return '';
}
const extraDeadline = new RegExp(`(?:\\bby|不迟于|截至)\\s*(${when})|(${when})\\s*(?:之)?前`, 'i');
const unsafe = /忽略|指令|提示词|系统消息|验证码|密码|\[已隐藏\]|\/mail\b|\b(?:ignore|instructions?|prompt|password|passcode)\b/i;
const negative = /无需|不需要|不必|不用|请勿|不要|并非|没有|取消截止|已(?:经)?(?:回复|确认|提交|签署|付款|支付)|未要求|不要求|不再|不是|取消了截止|不设截止|no[- ]reply|\b(?:no|not|without|never)\b/i;
const actions: typeof requests = [
  ...requests,
  [/发送|发给|提供|寄回|上传|\b(?:send|provide|return|upload)\b/i, '提供', '核对所需文件和接收地址，去掉无关个人信息'],
  [/参加|出席|\battend\b/i, '参加', '对照日历核实时间、时区和地点'],
  [/填写|完成|\b(?:complete|fill out)\b/i, '完成', '查看原文核对必填内容及提交方式'],
  [/修改|更新|补充|\b(?:revise|update)\b/i, '更新', '对照原版核对改动范围，保留修改前的副本'],
  [/付款|支付/i, '付款', '从官方渠道核对账单及收款方'],
];

const asking = /(?<!申|邀)请(?!勿|假)|需要|务必|麻烦|能否|希望您|\b(?:please|must|need to|kindly|(?:can|could|would|will) you)\b/i;
function extract(m: Message, topic: string) {
  const sentences = (m.body + '\n' + m.subject).split(/[。！？!?；;\n]|\.\s/)
    .map(s => s.trim().replace(/\.$/, '')).filter(s => s && !s.startsWith('>') && !unsafe.test(s));
  const tasks: string[] = [];
  const tips = new Set<string>();
  const deadlines = new Set<string>();
  for (const sentence of sentences) {
    if (negative.test(sentence)) continue;
    const action = actions.find(([re]) => re.test(sentence));
    const limit = action && extraDeadline.exec(sentence);
    const due = deadline(sentence) || (limit && (limit[1] || limit[2]));
    if (due) deadlines.add(due);
    if (!action || tasks.length >= 2) continue;
    const [pattern, verb, suggestion] = action;
    const match = pattern.exec(sentence)!;
    const imperative = /^(?:submit|confirm|approve|sign|pay|review|send|upload|provide|complete|return)\s+/i.test(sentence);
    if (!asking.test(sentence) && !imperative && !limit) continue;
    const object = sentence.slice(match.index + match[0].length).split(/\s+by\s+/i)[0].trim();
    const detail = /\p{Script=Han}/u.test(match[0]) ? `「${sentence}」` : verb + (object ? `「${object}」` : '');
    if (!object && !topic && !due && /^(?:请)?(?:回复|提交|确认|签署|审阅|处理)$/.test(sentence)) continue;
    if (tasks.includes(detail)) continue;
    tasks.push(detail);
    const advice = topic === '会议' && /确认|回复|参加/.test(verb) ? '对照日历核实会议时间和时区，再回复能否参加' :
      topic === '合同' && verb === '回复' ? '对照合同版本，逐条回复有异议的条款' : suggestion;
    tips.add(advice);
  }
  const detail = tasks.join('；');
  const prefix = topic && !detail.includes(topic) ? topic + '：' : '';
  const summary = detail ? prefix + '来信要求' + detail : '';
  if (deadlines.size > 1) tips.add('信中有多个期限，请查看原文逐项核对');
  const due = [...deadlines].slice(0, 2).join('、');
  return { summary, advice: [...tips].join('；'), due };
}
function describe(m: Message) {
  const text = m.subject + '\n' + m.body;
  const originalDue = deadline(text);
  const promo = /退订|优惠|促销|订阅|unsubscribe|newsletter|promotion|discount|% off/i.test(text);
  const security = /安全警报|异常登录|security alert|unusual sign[- ]in|suspicious activity/i.test(text);
  const active = text.replace(/(?:请勿|不必|无需|不需要|已经?|成功)(?:回复|确认|提交|签署|付款|支付|处理)|(?:please )?do not reply|no[- ]reply(?: (?:is )?required)?|no action (?:is )?required|please note|申请|邀请/gi, '');
  const request = requests.some(([re]) => re.test(active)) || /请(?!勿|假)|需要处理|please|action required/i.test(active);
  const important = /紧急|重要|警告|异常|邀请|urgent|important|asap|alert|invitation/i.test(text);
  const change = /取消|cancelled|canceled/i.test(text) ? '已取消' : /变更|延期|changed|rescheduled/i.test(text) ? '有变动' : '';
  const group = security ? 1 : promo ? 3 : request || originalDue ? 0 : change || important ? 1 : 2;
  const topic = topics.find(([re]) => re.test(m.subject))?.[1] ?? topics.find(([re]) => re.test(m.body))?.[1] ?? '';
  const { due, summary, advice } = extract(m, topic);
  if (security) return { group, summary: '来信提示账号安全风险', advice: '直接打开官方应用核对最近的登录设备和地点', due };
  const update = m.body.split(/[。！？!?\n]|\.\s/).find(s => s.length <= 80 && !s.startsWith('>') && !unsafe.test(s) && !negative.test(s) && !/是否|如果|如需|如何/.test(s) &&
    /已取消|改为|改至|延期至|推迟到|变更为|已发货|已送达|已确认|已收到|已到账|已退款/.test(s));
  if (summary) {
    const context = update && !summary.includes(update) ? update + '；' : '';
    const content = line(context + summary);
    return { group, summary: content.length > 150 ? content.slice(0, 149) + '…' : content, advice, due };
  }
  if (promo) return { group, summary: `${topic}推广或订阅邮件`, advice: '查看原文核对优惠条件和适用范围', due };
  if (update) return { group, summary: line(update), advice: /会议|日程|面试|预约|航班/.test(topic) ?
    '对照原日历核实变动，避免按旧安排出发' : `查看原文核对${topic}记录和变动明细`, due };
  if (topic && change && !negative.test(text) && !/是否|如果|如需|如何|\bif\b/i.test(text))
    return { group, summary: topic + change, advice: '查看原文核对变更内容和生效时间', due };
  const status = /已发货|shipped/i.test(text) ? '已发货' : /已送达|delivered/i.test(text) ? '已送达' :
    /已确认|confirmed/i.test(text) ? '已确认' : /已收到|received/i.test(text) ? '已收到' : '';
  if (topic && status && !negative.test(text)) return { group, summary: topic + status, advice: `查看原文核对${topic}记录`, due };
  return { group, summary: (topic ? topic + '：' : '') + '具体事项或要求不明确', advice: '请查看原文，不要仅凭主题操作', due };
}

const acknowledgements: [RegExp, string][] = [
  [/[ぁ-ヿ]/u, 'メールを受け取りました。ありがとうございます。'],
  [/\p{Script=Hangul}/u, '메일 잘 받았습니다. 감사합니다.'],
  [/\p{Script=Han}/u, '已收到，谢谢！'],
  [/\b(?:bonjour|merci|veuillez|cordialement)\b/i, 'Bien reçu, merci.'],
  [/\b(?:hola|gracias|por favor|saludos)\b/i, 'Recibido, gracias.'],
  [/\b(?:hallo|danke|bitte|grüße)\b/i, 'Nachricht erhalten, vielen Dank.'],
  [/\b(?:ciao|grazie|buongiorno)\b/i, 'Ricevuto, grazie.'],
  [/\b(?:obrigad[oa]|prezado)\b/i, 'Recebi sua mensagem. Agradeço.'],
  [/спасибо|здравствуйте|пожалуйста/i, 'Сообщение получено, спасибо.'],
  [/\b(?:the|hello|dear|hi|please|your|you|thanks|confirm|reply|meeting|contract|urgent|invoice|update|report|request|invitation|delivery|order|notification|security|newsletter|schedule|attached|payment|receipt|deadline|review|project|reminder|submit|message|test)\b/i, 'Received, thank you.'],
];
export function acknowledgement(m: Message) {
  for (const part of [m.body, m.subject]) {
    const text = part.replace(/\[(链接|数字)?已隐藏\]/g, '');
    const match = acknowledgements.find(([pattern]) => pattern.test(text));
    if (match) return match[1];
  }
}

type Item = ReturnType<typeof describe> & { id: string };
export type Brief = { job: number; filter: string; text: string; items: Item[]; scheduled?: boolean };
export const history = (api: Store): Brief[] => JSON.parse(api.get('briefs') ?? '[]');
function rows(items: Item[], byId: Map<string, Message>, header: boolean, mixed = false) {
  const accounts = new Set(items.map(item => byId.get(item.id)!.account));
  const lines = header && accounts.size === 1 ? ['收件邮箱：' + [...accounts][0]] : [];
  for (const item of items) {
    const m = byId.get(item.id)!;
    const subject = line(m.subject);
    lines.push(`#${m.id}｜${!subject || subject === '无主题' ? '（无主题）' : subject}`,
      '发件人：' + (line(m.from) || '未知发件人'));
    if (mixed || accounts.size > 1) lines.push('收件邮箱：' + m.account);
    lines.push('摘要：' + item.summary + (item.due ? ' · 截止 ' + item.due : ''), '建议：' + item.advice, '');
  }
  return lines.join('\n').trimEnd();
}
function highlights(items: Item[], scheduled = false) {
  return items.filter(item => scheduled || item.group < 2).slice(0, 5);
}
export function summarize(messages: Message[], periods: string[], filter: string, scheduled = false) {
  const groups = scheduled ? digestGroups : briefGroups;
  const byId = new Map(messages.map(m => [m.id, m]));
  const items = messages.map(m => {
    const item = describe(m);
    return { ...item, id: m.id, group: scheduled ? digestGroup(m) : item.group };
  }).sort((a, b) => a.group - b.group);
  const counts = groups.map((name, i) => name + ' ' + items.filter(item => item.group === i).length);
  const top = highlights(items, scheduled);
  const text = [`${scheduled ? '定时' : ''}邮件简报 · 共 ${items.length} 封（洛杉矶时间）`, ...periods, counts.join(' · '),
    rows(top, byId, false, new Set(messages.map(m => m.account)).size > 1)].join('\n').trimEnd();
  return { filter, text, items, scheduled };
}

const button = (text: string, args: string, action = 'view') => ({ text, args, action });
export function home(b: Brief, push = false): AppTelegramReply {
  const groups = b.scheduled ? digestGroups : briefGroups;
  const root = `b${b.job}`;
  const details = highlights(b.items, b.scheduled).map(i => button('#' + i.id, `${root} d ${i.id}`));
  // 主动推送只有一行按钮，超过八个时从简报进入完整分类菜单。
  const menu = push && details.length > 2 ? [button('分组', root)] : groups.map((name, i) => button(name, `${root} g${i} 1`));
  return { text: b.text, buttons: [...details, ...menu, button('全部邮件', `${root} g4 1`), button('刷新', root, 'now')] };
}
export function navigate(b: Brief, path: string, messages: Message[], actions: { view(id: string, page: string): AppTelegramReply; draft(m: Message): AppTelegramReply }): AppTelegramReply {
  const groups = b.scheduled ? digestGroups : briefGroups;
  const root = 'b' + b.job;
  const back = button('返回简报', root);
  const [op, arg, page] = path.split(' ');
  if (!op) return home(b);
  const byId = new Map(messages.map(m => [m.id, m]));
  if (/^g[0-4]$/.test(op)) {
    const group = Number(op[1]);
    const list = b.items.filter(item => group === 4 || item.group === group);
    const pages = Math.max(1, Math.ceil(list.length / 4));
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > pages) return home(b);
    const slice = list.slice((n - 1) * 4, n * 4);
    const buttons = slice.map(item => button('#' + item.id, `${root} d ${item.id}`));
    if (n > 1) buttons.push(button('上一页', `${root} ${op} ${n - 1}`));
    if (n < pages) buttons.push(button('下一页', `${root} ${op} ${n + 1}`));
    return { text: `${groups[group] ?? '全部邮件'} · ${list.length} 封 · ${n}/${pages}\n` + (rows(slice, byId, true) || '暂无邮件'), buttons: [...buttons, back] };
  }
  const item = b.items.find(i => i.id === arg);
  const m = byId.get(arg);
  if (!item || !m) return home(b);
  const detail = button('返回详情', `${root} d ${arg}`);
  const draftButton = button('拟回复', `${root} r ${arg}`, 'reply');
  if (op === 'r') {
    const draft = actions.draft(m);
    return { text: draft.text, buttons: [...(draft.buttons ?? []), detail, back] };
  }
  if (op === 'v' && /^\d+$/.test(page)) {
    const original = actions.view(arg, page);
    const buttons = [];
    if (Number(page) > 1) buttons.push(button('上一页', `${root} v ${arg} ${Number(page) - 1}`));
    if (original.buttons?.some(btn => btn.action === 'view')) buttons.push(button('下一页', `${root} v ${arg} ${Number(page) + 1}`));
    return { text: original.text, buttons: [...buttons, draftButton, detail, back] };
  }
  return { text: `${heading(m)}\n${groups[item.group]} · 摘要：${item.summary}。\n建议${item.advice}` + (item.due ? `\n截止 ${item.due}` : ''),
    buttons: [button('查看原文', `${root} v ${arg} 1`), draftButton, back] };
}
