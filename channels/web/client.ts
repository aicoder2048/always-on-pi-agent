export const client = String.raw`<script>
const aoa = (() => {
  let ticket = location.hash.slice(1);
  if (ticket) history.replaceState(null, '', location.pathname);
  const app = location.pathname.split('/')[1];
  const pending = 'pending:' + location.pathname;
  let watch, last, polling, busy = false, connected = false;
  let expires = 0;
  function notice(message, temporary = false) {
    expires = temporary ? Date.now() + 6000 : 0;
    const area = document.getElementById('notice');
    area.toggleAttribute('data-connected', message === '已连接青鸟');
    area.textContent = message;
  }
  async function request(path, body) {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? {'Content-Type':'application/json'} : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(7000)
    });
    if (response.status === 403) {
      if (path === 'session') ticket = '';
      throw new Error('请回到青鸟用 /aoa:' + app + ' open 重新打开。');
    }
    if (!response.ok && response.status !== 409) throw new Error();
    return response.json();
  }
  function offline(error) {
    connected = false;
    notice('与青鸟的连接已断开。' + (error.message.startsWith('请回') ? error.message :
      '请检查 Pi，重新连接后先核对任务。'));
  }
  async function refresh() {
    if (ticket) {
      await request('session', {ticket});
      ticket = '';
    }
    const id = sessionStorage.getItem(pending);
    const {state, message} = await request('state' + (id ? '?request=' + id : ''));
    const next = JSON.stringify(state);
    if (id) {
      notice(message ?? '上次操作结果待核对，请检查当前状态和 /aoa:alwayson inbox。', !!message);
      sessionStorage.removeItem(pending);
    } else if (!connected || (expires && (next !== last || Date.now() >= expires))) {
      notice('已连接青鸟');
    }
    if (next !== last) {
      watch(state);
      last = next;
    }
    connected = true;
  }
  async function poll() {
    if (busy || polling) return;
    polling = refresh().catch(offline);
    await polling;
    polling = undefined;
  }
  return {
    async watch(render) {
      watch = render;
      await poll();
      setInterval(poll, 2000);
    },
    read(kind, objectId) {
      return request('read/' + encodeURIComponent(kind) + '/' + encodeURIComponent(objectId));
    },
    async act(action, objectId, args = {}) {
      if (busy || !connected) return false;
      busy = true;
      const requestId = crypto.randomUUID();
      try {
        await polling;
        if (!connected) return false;
        sessionStorage.setItem(pending, requestId);
        const result = await request('action', {app, action, objectId, args, requestId});
        await refresh();
        notice(result.message, result.ok);
        return result.ok;
      } catch (e) {
        offline(e);
        return false;
      } finally {
        busy = false;
      }
    }
  };
})();
</script>`;
