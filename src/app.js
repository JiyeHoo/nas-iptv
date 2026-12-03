const $ = id => document.getElementById(id);
let current;

function tell(text,error=false) {
  $('feedback').textContent = text;
  $('feedback').classList.toggle('error',error);
}

function render(data) {
  current = data;
  for (const field of ['source','alias','player']) $(field).value = data[field];
  $('enabled').checked = data.enabled;
  $('play-port').textContent = data.playPort;
  $('state').textContent = data.enabled ? '已开启' : '未开启';
  $('state').classList.toggle('on',data.enabled);
  $('link').value = data.url;
  $('link-box').hidden = !data.enabled;
  $('disabled').hidden = data.enabled;
  $('workspace').hidden = false;
}

async function request(path, options={}) {
  const reply = await fetch('./api/'+path,{...options,signal:AbortSignal.timeout(25_000)});
  if (reply.status === 401) throw new Error('应用登录已过期，请重新打开应用');
  const result = await reply.json();
  if (!reply.ok) throw new Error(result.message || '暂时无法完成请求');
  return result;
}

function settings() {
  return {source:$('source').value.trim(),alias:$('alias').value.trim(),player:$('player').value.trim(),enabled:$('enabled').checked};
}

async function submit(path) {
  const buttons = [...$('settings').querySelectorAll('button')];
  for (const button of buttons) button.disabled = true;
  tell(path === 'settings' ? '正在保存…' : '正在读取直播清单…');
  try {
    const result = await request(path,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision:current.revision,settings:settings()})});
    if (path === 'settings') {
      render(result);
      tell(result.enabled ? '订阅已开启。请用电视播放器试播一个频道。' : '设置已保存，电视订阅处于关闭状态。');
    } else {
      tell(`清单可读取，共 ${result.count} 个同源频道。${result.skipped ? `已跳过 ${result.skipped} 条地址。` : ''}请用播放器确认出画。`);
    }
  } catch (error) { tell(error.message,true); }
  finally { for (const button of buttons) button.disabled = false; }
}

$('settings').addEventListener('submit',event=>{ event.preventDefault(); submit('settings'); });
$('check').addEventListener('click',()=>submit('check'));
$('copy').addEventListener('click',async()=>{
  const input = $('link');
  try { await navigator.clipboard.writeText(input.value); tell('已复制订阅地址。'); }
  catch { input.focus(); input.select(); tell('已选中地址，请手动复制。'); }
});

try { render(await request('settings')); tell(''); }
catch (error) { tell(error.message,true); }
