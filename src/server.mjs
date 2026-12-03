import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { appMount, isPort, loadState, saveState, validSettings } from './settings.mjs';
import { PlaybackError, createCatalog, createMedia, mediaIdleTimer } from './media.mjs';

const assets = new Map([
  ['/', ['index.html','text/html; charset=utf-8']],
  ['/app.css',['app.css','text/css; charset=utf-8']],
  ['/app.js',['app.js','text/javascript; charset=utf-8']],
  ['/watch-player.js',['watch-player.js','text/javascript; charset=utf-8']],
  ['/hls.min.js',['vendor/hls.min.js','text/javascript; charset=utf-8']],
].map(([path,[file,type]])=>[path,{type,body:readFileSync(new URL(file,import.meta.url))}]));
const pages = new Set(['/','/watch','/tv','/settings']);
const common = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const csp = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const mediaPath = /^\/(channel|media)\/([A-Za-z0-9_-]{32})(?:\.(?:m3u8|ts))?$/;
const mediaTypes = /^(?:video\/(?:mp2t|mp4)|audio\/(?:aac|mp4|mpeg|mp2t)|text\/vtt)$/i;

function send(req,res,status,body='',type='text/plain; charset=utf-8',extra={}) {
  res.writeHead(status,{...common,'Content-Type':type,'Content-Length':Buffer.byteLength(body),...extra});
  res.end(req.method === 'HEAD' ? undefined : body);
}

function json(req,res,status,body) {
  send(req,res,status,JSON.stringify(body),'application/json; charset=utf-8');
}

async function bodyJSON(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new PlaybackError('请提交 JSON 设置',415,'BAD_SETTINGS');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 8192) throw new PlaybackError('应用设置内容过长',413,'BAD_SETTINGS');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new PlaybackError('应用设置格式无效',400,'BAD_SETTINGS'); }
}

function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  try {
    const origin = new URL(req.headers.origin);
    return ['http:','https:'].includes(origin.protocol) && origin.host === req.headers.host && origin.origin === req.headers.origin;
  } catch { return false; }
}

function context(req,res,audienceSignal) {
  const controller = new AbortController();
  res.once('close',()=>controller.abort());
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new PlaybackError('不支持该 Range 格式',416,'BAD_RANGE');
  return {signal:AbortSignal.any([controller.signal,audienceSignal]),method:req.method,range};
}

function listen(server,port) {
  return new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{
      server.off('error',reject);
      resolve(server.address().port);
    });
  });
}

export async function start({host,port,mount,home}) {
  if (host !== '127.0.0.1' || !isPort(port) || !appMount.test(mount ?? '') || !isAbsolute(home ?? '')) {
    throw new Error('需要 Relay 分配的回环地址、管理端口、挂载路径和应用目录');
  }
  let state = loadState(home);
  const webBase = mount+'/api/watch/';
  let catalog = state.settings.source ? createCatalog(state.settings) : null;
  let web = catalog ? createMedia(catalog,{base:webBase}) : null;
  let tv = state.settings.enabled ? createMedia(catalog,{player:new URL(state.settings.player)}) : null;
  const active = {web:0,tv:0};
  let tvCheck;

  const snapshot = () => ({playPort:state.playPort,revision:state.revision,...state.settings,
    url:tv ? new URL('all.m3u',tv.player).href : ''});

  async function checkTV(req,res) {
    if (!tv) throw new PlaybackError('请先开启电视订阅',409,'TV_DISABLED');
    if (tvCheck) throw new PlaybackError('正在检测电视入口',429,'BUSY');
    const scope = tv;
    tvCheck = true;
    try {
      const reply = await fetch(new URL('all.m3u',scope.player),{redirect:'error',
        signal:AbortSignal.any([scope.signal,AbortSignal.timeout(7000)])});
      const reader = reply.body?.getReader();
      let start = Buffer.alloc(0);
      try {
        while (reader && start.length < 12) {
          const {done,value} = await reader.read();
          if (done) break;
          start = Buffer.concat([start,Buffer.from(value.subarray(0,12-start.length))]);
        }
      } finally { await reader?.cancel(); }
      if (!reply.ok || !/^#EXTM3U(?:\s|$)/.test(start.toString().replace(/^\ufeff/,''))) {
        throw new PlaybackError('电视入口暂时无法读取，请核对应用中心的局域网转发设置',502,'TV_UNREACHABLE');
      }
      return json(req,res,200,{readable:true});
    } catch (error) {
      if (error instanceof PlaybackError) throw error;
      throw new PlaybackError('电视入口暂时无法读取，请核对局域网地址与访问设置',502,'TV_UNREACHABLE');
    } finally { tvCheck = false; }
  }

  async function edit(req,res,path) {
    if (req.method !== 'POST') return send(req,res,405,'','text/plain',{Allow:'POST'});
    if (!sameOrigin(req)) return json(req,res,403,{message:'请从应用中心打开管理页'});
    const data = await bodyJSON(req);
    if (path === '/api/tv-check') return checkTV(req,res);
    if (!data || Array.isArray(data) || Object.keys(data).some(key=>!['revision','settings'].includes(key))) {
      throw new PlaybackError('应用设置格式无效',400,'BAD_SETTINGS');
    }
    let settings;
    try { settings = validSettings(data.settings,state.playPort); }
    catch (error) { throw new PlaybackError(error.message,400,'BAD_SETTINGS'); }

    if (path === '/api/check') {
      if (!settings.source) throw new PlaybackError('请填写直播源地址',400,'BAD_SETTINGS');
      const candidate = createCatalog(settings);
      try {
        const {count,skipped} = await candidate.refresh();
        return json(req,res,200,{count,skipped,checkedAt:candidate.diagnostic().updatedAt});
      } finally { candidate.close(); }
    }

    const checkRevision = ()=>{
      if (data.revision !== state.revision) throw new PlaybackError('设置已变化，请刷新后重试',409,'SETTINGS_CHANGED');
    };
    checkRevision();
    const sourceChanged = settings.source !== state.settings.source || settings.alias !== state.settings.alias;
    const tvChanged = sourceChanged || settings.player !== state.settings.player || settings.enabled !== state.settings.enabled;
    const nextCatalog = sourceChanged ? (settings.source ? createCatalog(settings) : null) : catalog;
    try {
      if (sourceChanged && nextCatalog) await nextCatalog.refresh();
      checkRevision();
      const next = {...state,revision:state.revision+1,settings};
      saveState(next);
      state = next;
    } catch (error) {
      if (sourceChanged) nextCatalog?.close();
      throw error;
    }
    if (sourceChanged) {
      web?.close();
      catalog?.close();
      catalog = nextCatalog;
      web = catalog ? createMedia(catalog,{base:webBase}) : null;
    }
    if (tvChanged) {
      tv?.close();
      tv = settings.enabled ? createMedia(catalog,{player:new URL(settings.player)}) : null;
    }
    return json(req,res,200,snapshot());
  }

  async function playback(req,res,path,audience) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req,res,405,'','text/plain',{Allow:'GET, HEAD'});
    const current = audience === 'web' ? web : tv;
    if (!current || (audience === 'tv' && req.headers.host !== current.player.host)) return send(req,res,404);
    const item = path.match(mediaPath);
    if (!item && !(audience === 'tv' && path === '/all.m3u')) return send(req,res,404);
    if (active[audience] >= 8) throw new PlaybackError('播放请求过多，请稍后重试',429,'BUSY');
    active[audience]++;
    try {
      const scope = context(req,res,current.signal);
      const from = audience === 'web' ? webBase+path.slice(1) : path;
      const result = item ? await current.resource(item[1],item[2],scope,from) : await current.playlist();
      if (current.signal.aborted || scope.signal.aborted) {
        await result.response?.body?.cancel();
        if (!res.destroyed) return send(req,res,404);
        return;
      }
      if (!result.response) return send(req,res,200,result.body,result.mime);
      const reply = result.response;
      const headers = {...common,'Content-Type':'application/octet-stream'};
      const type = reply.headers.get('content-type')?.split(';',1)[0].trim();
      if (mediaTypes.test(type)) headers['Content-Type'] = type;
      for (const key of ['content-length','accept-ranges','content-range']) {
        const value = reply.headers.get(key);
        if (value && !(key === 'content-length' && reply.headers.get('content-encoding'))) headers[key] = value;
      }
      res.writeHead(reply.status,headers);
      if (req.method === 'HEAD' || !reply.body) return res.end();
      await pipeline(reply.body,mediaIdleTimer(),res,{signal:scope.signal});
    } finally { active[audience]--; }
  }

  async function manage(req,res) {
    const path = req.url.startsWith(mount+'/') ? req.url.slice(mount.length) : '';
    if (path.startsWith('/api/watch/')) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(req,res,403);
      return playback(req,res,path.slice('/api/watch'.length),'web');
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/readyz') return send(req,res,200,'ok');
      if (path === '/api/settings' && req.headers['sec-fetch-site'] !== 'cross-site') return json(req,res,200,snapshot());
      if (path === '/api/channels' && req.headers['sec-fetch-site'] !== 'cross-site') {
        return json(req,res,200,catalog ? await catalog.directory() : {status:'empty',count:0,skipped:0,updatedAt:null,channels:[]});
      }
      const asset = assets.get(pages.has(path) ? '/' : path);
      if (asset) return send(req,res,200,asset.body,asset.type,{'Content-Security-Policy':csp});
      return send(req,res,404);
    }
    if (!['/api/settings','/api/check','/api/tv-check'].includes(path)) return send(req,res,404);
    return edit(req,res,path);
  }

  const make = (handler,sendError) => createServer({headersTimeout:8_000,requestTimeout:12_000,maxHeaderSize:24*1024},(req,res)=>{
    Promise.resolve(handler(req,res)).catch(error=>{
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      sendError(req,res,error instanceof PlaybackError ? error : new PlaybackError('暂时无法完成请求',500,'INTERNAL'));
    });
  });
  const player = make((req,res)=>{
    if ((req.url === '/' || req.url === '/health') && ['GET','HEAD'].includes(req.method)) return send(req,res,200,'电视直播订阅 · 播放入口');
    return playback(req,res,req.url,'tv');
  },(req,res,error)=>send(req,res,error.status,error.message));
  const admin = make(manage,(req,res,error)=>json(req,res,error.status,{code:error.code,message:error.message}));
  const close = ()=>{
    web?.close();
    tv?.close();
    catalog?.close();
    for (const server of [admin,player]) {
      server.close();
      server.closeAllConnections();
    }
  };
  try {
    await listen(admin,port);
    const playPort = await listen(player,state.playPort);
    if (playPort !== state.playPort) {
      state.playPort = playPort;
      saveState(state);
    }
    return {adminPort:port,playPort,close};
  } catch (error) { close(); throw error; }
}
