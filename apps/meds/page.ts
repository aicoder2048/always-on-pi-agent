export const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>吃药提醒</title>
<style>
:root{color-scheme:light dark;--bg:#f3f6fa;--card:#fff;--text:#182d3a;--sub:#566778;--line:#dce5ec;--accent:#086c63;--tint:#def4ee;--green:#08734b;--orange:#a54900;--blue:#165fc2;--red:#ba3044;--gray:#566575}
@media(prefers-color-scheme:dark){
:root{--bg:#10161d;--card:#1d2731;--text:#f2f6fb;--sub:#b2c1cf;--line:#354350;--accent:#80e0cc;--tint:#193d3b;--green:#65e2ab;--orange:#ffb370;--blue:#88bcff;--red:#ff8997;--gray:#b4c1ce}
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:1000px;margin:auto;padding:24px clamp(18px,4vw,40px) 60px}
h1,h2,h3,p{margin:0}
h1{font-size:1.4rem}
h2{font-size:1.15rem;margin:24px 0 12px}
h3{font-size:1rem}
p{white-space:pre-wrap;margin:6px 0}
small,label{display:block;color:var(--sub);font-size:.9rem}
small+small{margin-top:4px}
header,.row,.actions,nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header,.row{justify-content:space-between}
nav{gap:3px;padding:4px;background:var(--card);border-radius:16px}
button,input,textarea{font:inherit;color:inherit;min-height:44px;border-radius:12px;border:1px solid transparent;padding:8px 14px}
button{cursor:pointer;background:var(--bg);color:var(--accent);font-weight:600}
button:hover{border-color:currentColor}
button:disabled{opacity:.4;cursor:default}
button:focus-visible,input:focus,textarea:focus{outline:3px solid var(--blue);outline-offset:2px}
nav button{background:transparent;color:var(--sub)}
nav button.active{background:var(--tint);color:var(--accent)}
button[type=submit],.primary{background:var(--accent);color:var(--card)}
.danger{color:var(--red)}
input,textarea{display:block;border-color:var(--line);width:100%;min-width:0;background:var(--bg);color:var(--text);margin:4px 0 14px}
label{min-width:0}
form h2,article h2{margin-top:0}
article,form,.panel{background:var(--card);padding:20px;border-radius:22px;box-shadow:0 3px 14px #122b4110;min-width:0}
:not(.layout)>article+article{margin-top:12px}
#stats{margin-bottom:12px}
#plans{margin-top:12px}
#plans button,form button{margin:8px 6px 0 0}
.actions{margin-top:14px}
.big button{flex:1;min-height:52px;font-size:1.06rem}
.pair,.layout,.overview{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}
.overview{grid-template-columns:2fr 3fr;align-items:stretch;margin-top:18px}
#feedback{position:sticky;top:6px;z-index:2;background:var(--card);padding:8px 12px;margin-top:12px;border-radius:14px;font-size:.9rem;box-shadow:0 3px 12px #10233810}
#notice{flex:1;min-width:150px}
#notice[data-connected]{display:none}
#feedback:has([data-connected]):has([hidden]){display:none}
#progress{display:flex;gap:18px;align-items:center}
#ring{display:grid;place-items:center;flex:none;width:92px;aspect-ratio:1;border-radius:50%;background:conic-gradient(var(--green) var(--done,0%),var(--line) 0)}
#percent{display:grid;place-items:center;background:var(--card);width:76px;aspect-ratio:1;border-radius:50%;font-size:1.3rem;font-weight:700}
#count,#when{font-size:1.55rem;letter-spacing:-.03em}
#next{background:linear-gradient(125deg,var(--tint),var(--card));color:var(--accent)}
#nextDrugs{color:var(--text)}
#timeline{border-left:2px solid var(--line);margin-left:8px;padding-left:22px}
#timeline article{position:relative}
#timeline article:before{content:'';position:absolute;left:-31px;top:26px;width:12px;height:12px;border-radius:50%;background:var(--tone);outline:4px solid var(--bg)}
.upcoming{box-shadow:0 0 0 2px var(--blue)}
time{font-size:1.17rem;font-weight:650}
.taken{--tone:var(--green)}
.late{--tone:var(--orange)}
.waiting{--tone:var(--blue)}
.missed{--tone:var(--red)}
.unknown{--tone:var(--gray)}
.badge,.day.mark{color:var(--tone);background:color-mix(in srgb,var(--tone) 12%,var(--card))}
.badge{padding:4px 10px;border-radius:20px;font-size:.87rem;font-weight:600}
.drug{display:block;margin:8px 0;font-size:1.06rem}
.metric{padding:12px 0;border-top:1px solid var(--line)}
.metric:last-child{padding-bottom:0}
#calendar{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;text-align:center;margin-top:14px}
.day{padding:5px 0;color:var(--sub)}
.day.today{outline:2px solid var(--accent)}
.day span{display:block;font-size:.8rem;line-height:1.2}
.legend{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px}
#selected{max-width:200px;margin:0}
#actual{margin:16px 0}
footer{margin-top:26px}
 [hidden]{display:none!important}
@media(min-width:760px){
#timeline .actions.big{max-width:430px}
.layout>form{position:sticky;top:70px}
}
@media(max-width:759px){
main{padding:16px 14px 42px}
input,textarea{font-size:16px}
.overview,.layout{grid-template-columns:1fr;gap:12px}
nav{width:100%;flex-wrap:nowrap}
nav button{flex:1;padding:6px 0;font-size:.88rem}
article,form,.panel{padding:16px}
#calendar{gap:4px}
.pair{gap:8px}
input{padding:8px 5px}
.big button{padding:9px 6px}
#ring{width:80px}
#percent{width:66px}
.actions{gap:7px}
#timeline{padding-left:16px}
#timeline article:before{left:-23px;width:10px;height:10px}
}
</style></head><body><main>
<header><div><h1>吃药提醒</h1><small id="date"></small></div>
<nav aria-label="主页面"><button id="go-home" class="active">今日</button><button id="go-logbook">历史记录</button><button id="go-fill">补记</button><button id="go-settings">服药计划</button></nav></header>
<div class="row" id="feedback"><span id="notice" role="status">正在连接青鸟…</span><button id="revert" hidden></button></div>
<section id="home">
<div class="overview"><div id="progress" class="panel"><div id="ring"><span id="percent"></span></div><div><small>今日进度</small><strong id="count"></strong><small id="remaining"></small></div></div>
<div id="next" class="panel"><h3>下一次服药</h3><strong id="when"></strong><div id="nextDrugs"></div></div></div>
<h2>今日服药时间轴</h2><div id="timeline"></div>
<h2>服药统计</h2><div id="stats" class="layout"></div><small>按计划日期和药名统计。跳过算漏服，未确认不算漏服。超过计划时间一小时才算晚吃。</small>
<h2>服药日历</h2><div class="panel"><div class="row"><button id="prev" aria-label="上个月">‹</button><strong id="month"></strong><button id="nextMonth" aria-label="下个月">›</button></div>
<div id="calendar"></div><div class="legend" id="legend"></div><small>点日期查看或补记。一天有多种状态时，底色优先显示漏服、未确认、晚吃、待服用、已服用。</small></div>
</section>
<section id="logbook" hidden><h2>服药历史</h2><div id="history"></div></section>
<section id="fill" hidden><div class="row"><h2>补记与修改</h2><input type="date" id="selected" aria-label="计划日期"></div>
<small>按计划日期查找。补记请填写实际服药日期和时间，可跨午夜。补记不改变提醒计划。</small>
<form id="actual" hidden><h2 id="actualTitle"></h2><p id="target"></p><div class="pair"><label>实际日期<input id="actualDay" type="date" required></label><label>实际时间<input id="actualTime" type="time" required></label></div><button type="submit">保存记录</button> <button type="button" id="dismiss">取消</button></form>
<h2 id="dayTitle"></h2><div id="entries"></div></section>
<section id="settings" hidden><h2>服药计划设置</h2><div class="layout"><form id="editor">
<h2 id="heading">添加计划</h2>
<label>药品名称<input name="name" maxlength="80" required></label>
<label>剂量<input name="dose" maxlength="80" required></label>
<label>每次服用（片）<input name="tablets" type="number" min="0.5" step="0.5" value="1" required></label>
<div class="pair"><label>服用时间<input type="time" name="time" required></label>
<label>每隔几天重复<input name="every" type="number" min="1" max="365" value="1" required></label></div>
<label>开始日期<input type="date" name="start" required></label>
<label>结束日期（含当天，留空长期）<input type="date" name="end"></label>
<label>备注 / 注意事项<textarea name="notes" rows="3" maxlength="500"></textarea></label>
<small>间隔填 1 表示每天，7 表示每周。一天多次请分开添加。编辑或暂停会取消已设的稍后提醒。</small>
<button type="submit">保存计划</button><button type="button" id="cancel">取消</button>
</form><section><h3>用药计划</h3><div id="plans"></div></section></div></section>
<footer><small>按电脑本地时间提醒。Telegram 管理私聊需开启通知。补发仅作提醒，请勿自行补服。</small></footer>
</main><script>
const el = id => document.getElementById(id);
const form = el('editor');
let editing, today;
function edit(plan) {
  form.reset();
  editing = plan?.id;
  el('heading').textContent = editing ? '编辑计划' : '添加计划';
  form.elements.start.value = today;
  form.elements.tablets.required = !plan || plan.tablets != null;
  if (plan) for (const field of form.elements) if (field.name) field.value = plan[field.name] ?? '';
}
el('cancel').onclick = () => edit();
form.onsubmit = async event => {
  event.preventDefault();
  const args = Object.fromEntries(new FormData(form));
  args.every = Number(args.every);
  if (args.tablets === '') delete args.tablets;
  else args.tablets = Number(args.tablets);
  if (await aoa.act(editing ? 'edit' : 'add', editing || 'new', args)) edit();
};
function add(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}
function medication({ name, dose, tablets }) {
  return name + ' · ' + dose + (tablets == null ? '' : ' · 每次 ' + tablets + ' 片');
}
const pages = ['home','logbook','fill','settings'];
let state, month, target, nextSlots, byDay;
function show(id) {
  for (const key of pages) {
    el(key).hidden = key !== id;
    el('go-' + key).className = key === id ? 'active' : '';
  }
  window.scrollTo(0,0);
}
for (const key of pages) el('go-' + key).onclick = () => show(key);
const badges = {
  taken: ['✓','已服用'], late: ['◷','吃了但晚了'], waiting: ['○','待服用'],
  missed: ['×','漏服'], unknown: ['?','未确认']
};
function kind(e) {
  if (e.state?.status === '已服用') return e.late ? 'late' : 'taken';
  if (e.state?.status === '跳过') return 'missed';
  if (e.status === '稍后提醒' || (!e.state && e.scheduled > today + ' ' + state.time)) return 'waiting';
  return 'unknown';
}
function badge(parent, key) {
  add(parent,'span',badges[key].join(' ')).className = 'badge ' + key;
}
function button(parent, text, click, style = '') {
  const b = add(parent,'button',text);
  b.className = style;
  b.onclick = click;
  return b;
}
function shift(day, n) {
  return new Date(Date.parse(day) + n * 86400000).toISOString().slice(0,10);
}
function dateTime(ms) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0,16).replace('T',' ');
}
function slots(day, includeInactive = false) {
  const rows = [...(byDay.get(day) || [])];
  for (const p of state.plans) {
    const scheduled = day + ' ' + p.time;
    if (day < p.start || (p.end && day > p.end) || (Date.parse(day)-Date.parse(p.start)) % (86400000*p.every)) continue;
    if (rows.some(e => e.id === p.id && e.scheduled === scheduled)) continue;
    const inactive = p.paused || day < p.next;
    if (!inactive || includeInactive) rows.push({...p,scheduled,inactive});
  }
  return rows.filter(e => includeInactive || e.state?.status !== '已取消').sort((a,b) => a.scheduled.localeCompare(b.scheduled));
}
function upcoming() {
  const list = [];
  const now = today + ' ' + state.time;
  for (const e of state.history) {
    if (e.status === '稍后提醒') list.push({...e,when:dateTime(e.state.until)});
  }
  for (const p of state.plans) {
    if (p.paused || !p.next) continue;
    const elapsed = (Date.parse(today)-Date.parse(p.next))/86400000;
    let day = shift(p.next, Math.max(0,Math.ceil(elapsed/p.every))*p.every);
    while (!p.end || day <= p.end) {
      const scheduled = day + ' ' + p.time;
      if (scheduled >= now && !byDay.get(day)?.some(e => e.id === p.id && e.scheduled === scheduled)) {
        list.push({...p,scheduled,when:scheduled});
        break;
      }
      const following = shift(day,p.every);
      if (following <= day) break;
      day = following;
    }
  }
  list.sort((a,b) => a.when.localeCompare(b.when));
  return list.filter(x => x.when === list[0].when);
}
function actOn(action, e, actual) {
  return aoa.act(action,e.id,{scheduled:e.scheduled,revision:e.revision,updated:e.updated,status:e.state?.status,actual});
}
function select(day) {
  el('selected').value = day;
  el('actual').hidden = true;
  renderDay(day);
  show('fill');
}
function openRecord(e) {
  select(e.scheduled.slice(0,10));
  target = e;
  el('actual').hidden = false;
  el('actualTitle').textContent = e.state?.status === '已服用' ? '修改实际时间' : '补记服药';
  el('target').textContent = e.scheduled + ' · ' + medication(e);
  const actual = e.state?.takenAt == null ? '' : dateTime(e.state.takenAt);
  el('actualDay').value = actual.slice(0,10) || e.scheduled.slice(0,10);
  el('actualTime').value = actual.slice(11);
  el('actualTime').focus();
}
el('dismiss').onclick = () => el('actual').hidden = true;
el('actual').onsubmit = async event => {
  event.preventDefault();
  const actual = el('actualDay').value + ' ' + el('actualTime').value;
  if (await actOn(target.state?.status === '已服用' ? 'correct' : 'backfill',target,actual)) el('actual').hidden = true;
};
el('selected').onchange = event => {
  const day = event.target.value;
  if (day && day <= today) select(day);
  else select(today);
};
function cardFor(parent, e, history = false) {
  const key = kind(e), taken = key === 'taken' || key === 'late';
  const cancelled = e.state?.status === '已取消';
  const card = add(parent,'article','');
  const next = nextSlots.some(x => x.id === e.id && x.scheduled === e.scheduled);
  card.className = key + (next ? ' upcoming' : '');
  const head = add(card,'div','');
  head.className = 'row';
  add(head,'time',(history ? e.scheduled : e.scheduled.slice(11)) + (next ? ' · 下一次' : ''));
  if (e.inactive || cancelled) add(head,'small',cancelled ? '已取消' : e.paused ? '已暂停' : '未安排提醒');
  else badge(head,key);
  add(card,'strong',(history ? e.state.status + ' · ' : '') + medication(e)).className = 'drug';
  if (e.notes) add(card,'p',e.notes);
  if (taken) add(card,'small',e.actual ? '实际 ' + e.actual : '实际时间未知');
  if (key === 'missed') add(card,'small','已跳过');
  if (key === 'unknown' && !cancelled && e.status && e.status !== '未确认') add(card,'small',e.status);
  if (e.state?.until) add(card,'small','再次提醒 ' + dateTime(e.state.until));
  if (history) add(card,'small','更新于 ' + new Date(e.updated).toLocaleString());
  if (taken) {
    const actions = add(card,'div','');
    actions.className = 'actions';
    button(actions,'修改时间',() => openRecord(e));
    button(actions,'撤销服药',() => actOn('undo',e));
    return;
  }
  const inquiry = e.state?.status === '未确认' || e.status === '已过期，未确认';
  if (!cancelled && !e.inactive && key !== 'missed' && (e.scheduled.startsWith(today) || inquiry)) {
    const actions = add(card,'div','');
    actions.className = 'actions big';
    button(actions,'已服用',() => inquiry ? openRecord(e) : actOn('log',e),'primary');
    button(actions,'跳过',() => actOn('skip',e),'danger');
    if (inquiry) {
      add(card,'small','请填写实际服药时间，仅核对记录，请勿自行补服。');
      return;
    }
  }
  button(card,'补记实际时间',() => openRecord(e),'actions');
}
function renderDay(day) {
  const rows = slots(day,true);
  el('dayTitle').textContent = day + ' · ' + rows.length + ' 项';
  el('entries').textContent = rows.length ? '' : '这一天没有计划或记录。';
  for (const e of rows) cardFor(el('entries'),e);
}
function renderHome() {
  const rows = slots(today), total = rows.length;
  const done = rows.filter(e => e.state?.status === '已服用').length;
  const missed = rows.filter(e => kind(e) === 'missed').length;
  const percent = total ? Math.round(done*100/total) + '%' : '0%';
  el('ring').style?.setProperty('--done',percent);
  el('percent').textContent = total ? percent : '—';
  el('count').textContent = done + ' / ' + total + ' 次';
  el('remaining').textContent = !total ? '今日无安排' : done === total ? '今日已完成' : '待记录 ' + (total-done-missed) + ' 次 · 漏服 ' + missed + ' 次';
  const when = nextSlots[0]?.when;
  el('when').textContent = !when ? '暂无后续安排' : when.startsWith(today) ? when.slice(11) : when;
  el('nextDrugs').textContent = '';
  for (const e of nextSlots) add(el('nextDrugs'),'p',medication(e) + (e.state?.until ? ' · 稍后提醒' : ''));
  el('timeline').textContent = total ? '' : '今天没有用药安排。';
  if (!state.plans.length) button(el('timeline'),'添加计划',() => show('settings'),'primary');
  for (const row of rows) cardFor(el('timeline'),row);
  el('stats').textContent = '';
  for (const summary of state.summaries || []) {
    const panel = add(el('stats'),'article','');
    add(panel,'h2','最近 ' + summary.days + ' 天');
    add(panel,'small',summary.from + ' 至 ' + summary.today);
    if (!summary.drugs.length) add(panel,'small','暂无用药记录。');
    for (const drug of summary.drugs) {
      const line = add(panel,'div','');
      line.className = 'metric';
      add(line,'strong',drug.name + ' · 连续服药 ' + drug.streak + ' 天');
      add(line,'small','晚吃 ' + drug.delayed.length + ' 天 · 漏服 ' + drug.missed.length + ' 天 · 未确认 ' + drug.pending.length + ' 天');
    }
  }
  renderCalendar();
}
function renderCalendar() {
  const grid = el('calendar');
  grid.textContent = '';
  el('month').textContent = month.slice(0,4) + ' 年 ' + Number(month.slice(5)) + ' 月';
  el('nextMonth').disabled = month >= today.slice(0,7);
  for (const w of '一二三四五六日') add(grid,'small',w);
  const start = month + '-01';
  for (let i = (new Date(start).getUTCDay()+6)%7; i>0; i--) add(grid,'span','');
  for (let day = start; day.startsWith(month); day = shift(day,1)) {
    const kinds = new Set(slots(day).map(kind));
    const key = ['missed','unknown','late','waiting','taken'].find(k => kinds.has(k));
    const b = button(grid,Number(day.slice(-2)),() => select(day),'day' + (key ? ' mark ' + key : '') + (day === today ? ' today' : ''));
    b.disabled = day > today;
    b.title = day + ' ' + [...kinds].map(k => badges[k][1]).join('、');
    b.ariaLabel = b.title;
    add(b,'span',key ? badges[key][0] : '·');
  }
}
el('prev').onclick = () => { month = shift(month+'-01',-1).slice(0,7); renderCalendar(); };
el('nextMonth').onclick = () => { month = shift(month+'-01',32).slice(0,7); renderCalendar(); };
for (const key of Object.keys(badges)) badge(el('legend'),key);
aoa.watch(snapshot => {
  state = snapshot;
  if (!today) form.elements.start.value = state.today;
  if (!month || month === today?.slice(0,7)) month = state.today.slice(0,7);
  if (!el('selected').value || (el('selected').value === today && el('actual').hidden)) el('selected').value = state.today;
  today = state.today;
  el('actualDay').max = el('selected').max = today;
  el('date').textContent = today + ' · 星期' + '日一二三四五六'[new Date(today).getUTCDay()];
  el('revert').hidden = !state.revert;
  if (state.revert) {
    el('revert').textContent = '撤销上次' + state.revert.label;
    el('revert').onclick = async () => {
      if (await aoa.act('revert',snapshot.revert.token)) {
        if (snapshot.revert.label === '计划操作') edit();
        el('actual').hidden = true;
      }
    };
  }
  byDay = new Map();
  for (const e of state.history) {
    const day = e.scheduled?.slice(0,10);
    if (!byDay.has(day)) byDay.set(day,[]);
    byDay.get(day).push(e);
  }
  nextSlots = upcoming();
  renderHome();
  renderDay(el('selected').value || today);
  const plans = el('plans'), history = el('history');
  plans.textContent = state.plans.length ? '' : '还没有计划，请先添加。';
  for (const p of state.plans) {
    const card = add(plans, 'article', '');
    const status = p.paused ? '已暂停' : p.end && p.next > p.end ? '无后续提醒' : '下次 ' + p.next;
    add(card, 'strong', p.time + ' · ' + medication(p));
    add(card, 'small', '每 ' + p.every + ' 天 · ' + p.start + ' 至 ' + (p.end || '长期') + ' · ' + status);
    if (p.notes) add(card, 'p', p.notes);
    add(card, 'button', '编辑').onclick = () => { edit(p); form.elements.namedItem('name').focus(); };
    add(card, 'button', p.paused ? '恢复' : '暂停').onclick = () => aoa.act(p.paused ? 'resume' : 'pause', p.id);
    const remove = add(card, 'button', '删除');
    remove.className = 'danger';
    remove.onclick = async () => {
      if (confirm('删除「' + p.name + '」的计划？服药历史会保留。') && await aoa.act('delete', p.id) && editing === p.id) edit();
    };
  }
  history.textContent = state.history.length ? '' : '暂无服药记录。';
  for (const e of state.history) cardFor(history,e,true);
});
</script></body></html>`;
