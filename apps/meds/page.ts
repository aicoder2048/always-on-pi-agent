export const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>吃药提醒</title>
<style>
*{box-sizing:border-box}body{font:16px/1.6 system-ui;margin:0;color:#173b39;background:#f4f7f5}
main{max-width:980px;margin:auto;padding:1.3rem}h1,h2,p{margin:0 0 .7rem}h2{font-size:1.2rem}
.layout{display:grid;grid-template-columns: minmax(300px, 2fr) 3fr;gap:1.5rem;align-items:start}
form,article{background:white;border:1px solid #d8e5df;padding:1.1rem;border-radius:14px;margin-bottom:.8rem;overflow-wrap:anywhere}
label{display:block;font-size:.92rem}input,textarea,button{font:inherit;border:1px solid #b7ccc7;border-radius:8px;padding:.46rem .7rem}
input,textarea{display:block;width:100%;margin:.2rem 0 .8rem;min-width:0}button{cursor:pointer;background:#edf6f3;color:#175a53;margin:.3rem .4rem 0 0}
button:hover{border-color:#126859}button[type=submit]{background:#10685e;color:white}.danger{color:#a23736;background:white}
small,#notice{color:#496660;display:block}#notice{position:sticky;top:0;padding:.6rem 0;background:#f4f7f5;margin-bottom:.7rem}
strong{color:#126859}article p{white-space:pre-wrap;margin:.25rem 0}.pair{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
@media(max-width:700px){.layout{display:block}main{padding:1rem}}
</style></head><body><main>
<h1>吃药提醒</h1><small>按电脑本地时间提醒。Telegram 管理私聊需开启通知。补发仅作提醒，请勿自行补服。</small>
<div id="notice" role="status">正在连接青鸟…</div>
<div class="layout"><form id="editor">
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
</form><section><h2>用药计划</h2><div id="plans"></div><h2>服药历史</h2><div id="history"></div></section></div>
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
aoa.watch(state => {
  const plans = el('plans'), history = el('history');
  if (!today) form.elements.start.value = state.today;
  today = state.today;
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
  for (const e of state.history) {
    const card = add(history, 'article', '');
    add(card, 'strong', e.state.status + ' · ' + medication(e));
    add(card, 'p', '计划 ' + e.scheduled);
    add(card, 'small', '更新于 ' + new Date(e.updated).toLocaleString());
    if (e.state.until) add(card, 'small', '再次提醒 ' + new Date(e.state.until).toLocaleString());
  }
});
</script></body></html>`;
