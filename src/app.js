import { createPlayer } from './watch-player.js';

const $ = id=>document.getElementById(id);
const base = new URL('./',import.meta.url);
const key = 'nas-iptv:'+base.pathname+':preferences';
const video = $('video');
const groupHeading = new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short'});
let settings;
let directory={status:'empty',channels:[]};
let page='watch';
let section='source';
let selectedId='';
let filter='all';
let catalogRequest=0;
let playerState='idle';
let prefs={favorites:[],recent:'',muted:false,showRecent:true};

try {
  const value=JSON.parse(localStorage.getItem(key));
  if (value && Array.isArray(value.favorites)) {
    prefs={favorites:value.favorites.filter(x=>typeof x==='string').slice(0,1024),
      recent:typeof value.recent==='string'?value.recent:'',muted:value.muted===true,showRecent:value.showRecent!==false};
  }
} catch { /* Preferences are optional when browser storage is restricted. */ }
video.muted=prefs.muted;

function savePrefs() {
  try { localStorage.setItem(key,JSON.stringify(prefs)); } catch { /* Normal playback still works. */ }
}

function tell(id,text,error=false) {
  const target=$(id);
  target.textContent=text;
  target.hidden=!text;
  target.classList.toggle('error',error);
}

async function api(name,data) {
  const headers=data===undefined ? {} : {'Content-Type':'application/json'};
  const response=await fetch(new URL('api/'+name,base),{method:data===undefined?'GET':'POST',
    headers,body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(26_000)});
  if (response.status===401 || response.redirected) throw new Error('应用登录已过期，请从应用中心重新打开。');
  const result=await response.json();
  if (!response.ok) throw new Error(result.message || '暂时无法完成请求');
  return result;
}

function values(patch={}) {
  return {source:settings.source,sourceName:settings.sourceName,alias:settings.alias,player:settings.player,enabled:settings.enabled,...patch};
}

function syncSettings() {
  $('source').value=settings.source;
  $('source-name').value=settings.sourceName;
  $('alias').value=settings.alias;
  $('player').value=settings.player;
  $('play-port').textContent=settings.playPort;
  $('subscription').value=settings.url;
  $('tv-state').textContent=settings.enabled?'已开启':'未开启';
  $('tv-link-box').hidden=!settings.enabled;
  $('tv-form').hidden=settings.enabled;
  $('pref-muted').checked=prefs.muted;
  $('pref-recent').checked=prefs.showRecent;
  renderHealth();
}

function renderHealth() {
  $('health-source').textContent=settings?.source ? (settings.sourceName||'直播源')+'已配置。' : '尚未添加直播源。';
  const updated=directory.updatedAt;
  $('health-updated').textContent=updated?'节目列表更新时间 '+groupHeading.format(new Date(updated))+
    (directory.status==='stale'?'，刷新失败，暂时显示上次结果。':''):'尚未读取节目列表。';
  $('health-tv').textContent=settings?.enabled?'局域网电视订阅已开启。':'局域网电视订阅已关闭。';
}

const choose=()=>directory.channels.find(channel=>channel.id===selectedId);
const withURL=channel=>({...channel,url:new URL('api/watch/channel/'+channel.id+'.m3u8',base).href});
const transportButtons=[$('previous'),$('next'),$('play')];

const player=createPlayer(video,({state,message,channel})=>{
  playerState=state;
  $('current-name').textContent=channel?.name || '直播播放器';
  $('current-state').textContent=state==='live'?'正在直播':message;
  $('current-state').classList.toggle('live',state==='live');
  $('cover').hidden=state==='live';
  $('spinner').hidden=!['loading','waiting'].includes(state);
  $('play-label').textContent=state==='idle'&&!channel?'选一个频道开始观看':channel?.name || '直播播放器';
  $('play-message').textContent=message;
  $('cover-play').hidden=!channel || channel.tvOnly || !['idle','paused','error','blocked'].includes(state);
  $('cover-play').textContent=state==='error'?'重试':state==='blocked'?'播放':'继续观看';
  $('cover-tv').hidden=state!=='unsupported';
  $('play').textContent=['live','loading','waiting'].includes(state)?'暂停':'播放';
  $('play').disabled=!channel || channel.tvOnly || state==='auth';
  if(state==='live'&&channel){
    prefs.recent=channel.id;
    savePrefs();
  }
});

function select(channel,autoplay) {
  selectedId=channel?.id ?? '';
  if (autoplay && channel && !channel.tvOnly) void player.start(withURL(channel));
  else player.enter(channel ? withURL(channel) : null);
  renderList();
}

function viewChannels() {
  const query=$('search').value.trim().toLocaleLowerCase();
  return directory.channels.filter(channel=>{
    const groupMatches=filter==='all'||(filter==='favorites'?prefs.favorites.includes(channel.id):'group:'+channel.group===filter);
    return groupMatches&&(!query||channel.name.toLocaleLowerCase().includes(query)||channel.group.toLocaleLowerCase().includes(query));
  });
}

function renderFilters() {
  const groups=[['all','全部'],['favorites','收藏'],...[...new Set(directory.channels.map(c=>c.group).filter(Boolean))].map(group=>['group:'+group,group])];
  if (!groups.some(([value])=>value===filter)) filter='all';
  $('filters').replaceChildren(...groups.map(([value,label])=>{
    const item=document.createElement('button');
    item.type='button';item.textContent=label;item.dataset.filter=value;
    item.setAttribute('aria-pressed',String(filter===value));
    return item;
  }));
}

function renderList() {
  const entries=viewChannels();
  const active=document.activeElement;
  const focusId=active && active.closest('#channel-list') ? active.dataset.id : undefined;
  const focusAction=focusId ? active.dataset.action : undefined;
  const rows=entries.map(channel=>{
    const row=document.createElement('li');
    const pick=document.createElement('button');
    const star=document.createElement('button');
    pick.className='pick';pick.type='button';pick.dataset.id=channel.id;pick.dataset.action='play';
    pick.textContent=channel.name;
    if(channel.id===selectedId){row.className='is-current';pick.setAttribute('aria-current','true');}
    if(channel.group || channel.tvOnly){
      const meta=document.createElement('small');
      meta.textContent=[channel.group,channel.tvOnly?'仅电视端':''].filter(Boolean).join(' · ');
      pick.append(meta);
    }
    const favorite=prefs.favorites.includes(channel.id);
    star.className='star';star.type='button';star.dataset.id=channel.id;star.dataset.action='favorite';
    star.textContent=favorite?'★':'☆';star.setAttribute('aria-label','收藏'+channel.name);
    star.setAttribute('aria-pressed',String(favorite));
    row.append(pick,star);
    return row;
  });
  if(!rows.length){
    const empty=document.createElement('li');
    empty.className='empty-channels';
    empty.textContent=filter==='favorites'&&!$('search').value?'还没有收藏的频道。':'没有匹配的频道。';
    rows.push(empty);
  }
  $('channel-list').replaceChildren(...rows);
  $('channel-count').textContent=directory.count===undefined?'':directory.count+' 路';
  for (const item of [$('previous'),$('next')]) item.disabled=!entries.length;
  if(focusId){
    const next=[...$('channel-list').querySelectorAll('button')].find(item=>item.dataset.id===focusId&&item.dataset.action===focusAction);
    next?.focus({preventScroll:true});
  }
}

function renderCatalog() {
  const hasSource=Boolean(settings?.source);
  $('watch-empty').hidden=hasSource;
  $('watch-grid').hidden=!hasSource;
  $('refresh-channels').hidden=!['stale','error'].includes(directory.status);
  const message=directory.error?.message || (directory.status==='loading'?'正在读取频道…':'');
  tell('catalog-status',directory.status==='stale'?message+'。目前显示上次列表。':message,directory.status==='error');
  renderFilters();
  renderList();
  renderHealth();
}

async function refreshCatalog() {
  const id=++catalogRequest;
  if(!settings.source){
    directory={status:'empty',channels:[]};renderCatalog();return;
  }
  if(!directory.channels.length){directory={status:'loading',channels:[]};renderCatalog();}
  try {
    const result=await api('channels');
    if(id!==catalogRequest)return;
    directory=result;
    if(!choose()){
      const recent=prefs.showRecent?directory.channels.find(c=>c.id===prefs.recent&&!c.tvOnly):undefined;
      select(recent||null,false);
    }
  } catch(error) {
    if(id!==catalogRequest)return;
    directory={...directory,status:directory.channels.length?'stale':'error',error:{message:error.message}};
  }
  renderCatalog();
}

function setPage(target,push=false) {
  if(page==='watch'&&target!=='watch')player.enter(choose()?withURL(choose()):null);
  page=target;
  for(const name of ['watch','tv','settings']){
    $('page-'+name).hidden=target!==name;
    const link=document.querySelector('nav [data-page="'+name+'"]');
    if(target===name)link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  if(push){
    const url=new URL(target,base);
    if(location.pathname!==url.pathname)history.pushState({},'',url);
    $(target+'-heading').focus();
  }
  if(target==='watch') renderCatalog();
}
function pathPage() {
  const last=location.pathname.slice(base.pathname.length).split('/')[0];
  return ['tv','settings'].includes(last)?last:'watch';
}
function setSection(target) {
  section=target;
  for(const name of ['source','prefs','health']){
    $('settings-'+name).hidden=target!==name;
    const tab=document.querySelector('[data-settings="'+name+'"]');
    if(target===name)tab.setAttribute('aria-current','page');else tab.removeAttribute('aria-current');
  }
}

async function configureSource(commit) {
  if(!$('source-form').reportValidity())return;
  const delta={source:$('source').value.trim(),sourceName:$('source-name').value.trim(),alias:$('alias').value.trim()};
  const buttons=$('source-form').querySelectorAll('button');
  for(const item of buttons)item.disabled=true;
  tell('source-feedback','正在读取直播清单…');
  try {
    const body={revision:settings.revision,settings:values(delta)};
    if(!commit){
      const result=await api('check',body);
      tell('source-feedback', '可读取 '+result.count+' 路同源频道。'+(result.skipped?'已跳过 '+result.skipped+' 条地址。':''));
    } else {
      settings=await api('settings',body);
      syncSettings();
      directory={status:'empty',channels:[]};
      $('search').value='';
      filter='all';
      select(null,false);
      tell('source-feedback','直播源已保存。');
      setPage('watch',true);
      await refreshCatalog();
    }
  } catch(error) {tell('source-feedback',error.message,true);}
  finally {for(const item of buttons)item.disabled=false;}
}

async function updateTV(enabled) {
  const buttons=[$('disable-tv'),...$('tv-form').querySelectorAll('button')];
  for(const item of buttons)item.disabled=true;
  try {
    settings=await api('settings',{revision:settings.revision,settings:values({enabled,...(enabled?{player:$('player').value.trim()}:{})})});
    syncSettings();
    tell('tv-feedback',enabled?'订阅已开启。请按电视接入步骤验证节目列表。':'电视订阅已关闭。');
  } catch(error){tell('tv-feedback',error.message,true);}
  finally {for(const item of buttons)item.disabled=false;}
}

async function copy(value,input) {
  try {await navigator.clipboard.writeText(value);tell('tv-feedback','已复制。');}
  catch {
    if(input){input.focus();input.select();}
    tell('tv-feedback',input?'地址已选中，请手动复制。':'此浏览器无法复制，请手动填入端口 '+value+'。');
  }
}

document.addEventListener('click',event=>{
  const link=event.target.closest('[data-page], .brand');
  if(link && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button===0){
    event.preventDefault();setPage(link.dataset.page||'watch',true);
  }
});
window.addEventListener('popstate',()=>setPage(pathPage()));
$('watch-add').addEventListener('click',()=>{setSection('source');setPage('settings',true);$('source').focus();});
for (const tab of document.querySelectorAll('[data-settings]')) tab.addEventListener('click',()=>setSection(tab.dataset.settings));
$('filters').addEventListener('click',event=>{
  const button=event.target.closest('[data-filter]');if (!button)return;
  filter=button.dataset.filter;renderFilters();renderList();
  [...$('filters').children].find(item=>item.dataset.filter===filter)?.focus({preventScroll:true});
});
$('search').addEventListener('input',renderList);
$('channel-list').addEventListener('click',event=>{
  const item=event.target.closest('[data-id]');if(!item)return;
  if(item.dataset.action==='favorite'){
    const id=item.dataset.id;
    prefs.favorites=prefs.favorites.includes(id)?prefs.favorites.filter(x=>x!==id):[...prefs.favorites,id];
    savePrefs();renderList();return;
  }
  const channel=directory.channels.find(c=>c.id===item.dataset.id);
  if(channel)select(channel,true);
});
$('channel-list').addEventListener('keydown',event=>{
  if(!event.target.matches('.pick')||!['ArrowDown','ArrowUp'].includes(event.key))return;
  const buttons=[...$('channel-list').querySelectorAll('.pick')];
  const index=(buttons.indexOf(event.target)+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;
  event.preventDefault();buttons[index]?.focus();
});
function move(delta) {
  const list=viewChannels();
  if(!list.length)return;
  const index=list.findIndex(item=>item.id===selectedId);
  const next=index<0?(delta>0?0:list.length-1):(index+delta+list.length)%list.length;
  select(list[next],true);
}
$('previous').addEventListener('click',()=>move(-1));
$('next').addEventListener('click',()=>move(1));
$('play').addEventListener('click',()=>['live','loading','waiting'].includes(playerState)?player.pause():player.start());
$('cover-play').addEventListener('click',()=>player.start());
$('mute').addEventListener('click',()=>{video.muted=!video.muted;});
$('volume').addEventListener('input',event=>{video.volume=Number(event.target.value)/100;if(video.volume>0)video.muted=false;});
video.addEventListener('volumechange',()=>{
  $('mute').setAttribute('aria-pressed',String(video.muted));
  $('mute').textContent=video.muted?'取消静音':'静音';
  $('volume').value=String(Math.round(video.volume*100));
});
if(video.requestFullscreen || video.webkitEnterFullscreen){
  $('fullscreen').addEventListener('click',async()=>{
    try {
      video.controls=true;
      if(video.requestFullscreen)await video.requestFullscreen();
      else video.webkitEnterFullscreen();
    } catch {video.controls=false;tell('app-status','当前浏览器无法进入全屏。',true);}
  });
  document.addEventListener('fullscreenchange',()=>{if(!document.fullscreenElement)video.controls=false;});
  video.addEventListener('webkitendfullscreen',()=>{video.controls=false;});
} else $('fullscreen').hidden=true;
document.addEventListener('visibilitychange',()=>{if(document.hidden&&['live','loading','waiting'].includes(playerState))player.pause();});
$('pref-muted').addEventListener('change',event=>{prefs.muted=event.target.checked;video.muted=prefs.muted;savePrefs();});
$('pref-recent').addEventListener('change',event=>{prefs.showRecent=event.target.checked;savePrefs();});
$('source-form').addEventListener('submit',event=>{event.preventDefault();void configureSource(true);});
$('check-source').addEventListener('click',()=>void configureSource(false));
$('refresh-channels').addEventListener('click',()=>void refreshCatalog());
$('health-refresh').addEventListener('click',async()=>{
  if (!settings.source) return tell('health-feedback','请先添加直播源。',true);
  $('health-refresh').disabled=true;
  tell('health-feedback','正在读取节目列表…');
  try {
    const reply=await api('check',{revision:settings.revision,settings:values()});
    tell('health-feedback','节目列表可读取，共 '+reply.count+' 路。');
    await refreshCatalog();
  } catch(error) {tell('health-feedback',error.message,true);}
  finally {$('health-refresh').disabled=false;}
});
$('tv-form').addEventListener('submit',event=>{event.preventDefault();void updateTV(true);});
$('disable-tv').addEventListener('click',()=>arrangeDialog());
function arrangeDialog(){
  const dialog=$('confirm-tv');
  if(typeof dialog.showModal!=='function'){if(confirm('关闭电视订阅？'))void updateTV(false);return;}
  dialog.returnValue='';
  dialog.showModal();
}
$('confirm-tv').addEventListener('close',()=>{if($('confirm-tv').returnValue==='confirm')void updateTV(false);});
$('copy-link').addEventListener('click',()=>void copy(settings.url,$('subscription')));
$('copy-port').addEventListener('click',()=>void copy(String(settings.playPort)));
$('test-tv').addEventListener('click',async()=>{
  $('test-tv').disabled=true;tell('tv-feedback','正在验证局域网订阅地址…');
  try {await api('tv-check',{});tell('tv-feedback','节目列表可读取。请在电视播放器选台确认出画。');}
  catch(error){tell('tv-feedback',error.message,true);}
  finally{$('test-tv').disabled=false;}
});

try {
  settings=await api('settings');
  syncSettings();
  for(const item of transportButtons)item.disabled=true;
  player.enter(null);
  setSection(section);
  setPage(pathPage());
  tell('app-status','');
  void refreshCatalog();
} catch(error){tell('app-status',error.message,true);}
