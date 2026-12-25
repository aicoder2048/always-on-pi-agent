export const page=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>信使</title>
<style>
body{max-width:800px;margin:auto;padding:24px;background:#f3f6f8;color:#182e40;font:16px/1.65 system-ui;overflow-wrap:anywhere}
section,article{background:white;padding:20px;margin:16px 0;border:1px solid #d3e1e6;border-radius:14px}
h1,h2{margin:0 0 10px} h2{font-size:19px}button,input,select{font:inherit;border:1px solid #abc3cb;background:white;color:inherit;padding:7px 12px;border-radius:8px;margin:3px;max-width:95%}
button{background:#08675f;color:white;cursor:pointer}button:disabled{opacity:.45}pre{white-space:pre-wrap;font:inherit;unicode-bidi:plaintext}small,summary{color:#436477}#notice{position:sticky;top:0;background:#ddf4ef;padding:8px;z-index:2}
</style></head><body><h1>信使</h1><div id="notice">连接中</div>
<section><h2>邮箱</h2><div id="accounts"></div><select id="provider"><option value="gmail">Gmail</option><option value="qq">QQ 邮箱</option><option value="outlook">Outlook</option></select><input id="address" type="email" placeholder="本人邮箱地址"><button id="add">接入</button>
<details><summary>如何授权？不要输入邮箱密码</summary>
<p>在 macOS「钥匙串访问」中新建密码项目。账户填小写邮箱地址，名称为 aoa.mail.gmail.read、aoa.mail.outlook.read 或 aoa.mail.qq.read。要发信请另建一项，把 read 换为 send，另行授权并开启发信。</p>
<p>Gmail 和 Outlook 请从自己的官方 OAuth 客户端获取访问令牌，填入钥匙串密码栏。也支持以 JSON 填入 client_id、refresh_token 和可选 client_secret。Google 需 userinfo.email 加 gmail.readonly 或 gmail.send，微软需 User.Read 加 Mail.Read 或 Mail.Send。不在这里粘贴令牌。</p>
<p>QQ 请在官网开启 IMAP/SMTP，使用专用授权码。服务商可能不区分读写权限。断开不会撤销官网授权。</p></details>
</section><section><h2>每天查阅 · 洛杉矶时间</h2><input id="times" aria-label="时间，以空格分开"><button id="save">保存时段</button><button id="now">立即查阅</button><p>首次最多查最近 25 封。简报也会保存在本机，开启青鸟通知后送至管理私聊。</p><pre id="report"></pre></section>
<section><h2>草稿与投递状态</h2><p>网页只能查看，不能授权发信。请在 Telegram 管理私聊用 /mail confirm 编号 核对草稿。验证码只可回复平台专用验证提示。</p><p id="authorization"></p><div id="drafts"></div></section>
<script>
const el=id=>document.getElementById(id);
const btn=(title,fn)=>{const b=document.createElement('button');b.type='button';b.textContent=title;b.onclick=fn;return b};
el('add').onclick=()=>aoa.act('connect','new',{address:el('address').value,provider:el('provider').value});
el('save').onclick=()=>aoa.act('times','schedule',{times:el('times').value});
el('now').onclick=()=>aoa.act('now','all');
aoa.watch(s=>{
 if(document.activeElement!==el('times'))el('times').value=s.times;
 el('report').textContent=s.report;
 el('authorization').textContent=s.authorization;
 el('accounts').replaceChildren(...s.accounts.map(a=>{
 const p=document.createElement('p');p.textContent=a.address+' · '+a.provider+' · '+a.status+' · 收信凭据'+(a.read?'已配置':'未就绪')+' · 独立发信凭据'+(a.send?'已配置':'未就绪')+' · 逐次发信'+(a.sending?'已开启':'已关闭')+' · '+(a.ready?'可申请授权':'暂不可发送')+' ';
 p.append(btn(a.sending?'关闭发信':'开启逐次发信',()=>aoa.act('permission',a.address,{enable:!a.sending})),btn('断开',()=>{if(confirm('断开邮箱并移除本机信使列表和草稿？'))aoa.act('disconnect',a.address)}));return p}));
 el('drafts').replaceChildren(...s.drafts.map(d=>{
 const box=document.createElement('article'),text=document.createElement('pre');text.textContent=d.preview;box.append(text);
 return box}));
 if(!s.drafts.length)el('drafts').textContent='暂无草稿。用 /mail reply 编号 正文 起草。';
});
</script></body></html>`;
