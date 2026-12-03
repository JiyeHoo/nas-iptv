import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { appMount, isPort, loadState, saveState, validSettings } from './settings.mjs';
import { PlaybackError, createMedia } from './media.mjs';

const assets = new Map([
  ['/', ['index.html','text/html; charset=utf-8']],
  ['/app.css',['app.css','text/css; charset=utf-8']],
  ['/app.js',['app.js','text/javascript; charset=utf-8']],
].map(([path,[file,type]])=>[path,{type,body:readFileSync(new URL(file,import.meta.url))}]));
const common = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const csp = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function send(req,res,status,body='',type='text/plain; charset=utf-8',extra={}) {
  res.writeHead(status,{...common,'Content-Type':type,'Content-Length':Buffer.byteLength(body),...extra});
  res.end(req.method === 'HEAD' ? undefined : body);
}

function json(req,res,status,body) {
  send(req,res,status,JSON.stringify(body),'application/json; charset=utf-8');
}

async function bodyJSON(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new PlaybackError('请提交 JSON 设置',415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 8192) throw new PlaybackError('应用设置内容过长',413);
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new PlaybackError('应用设置格式无效',400); }
}

function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  try {
    const origin = new URL(req.headers.origin);
    return ['http:','https:'].includes(origin.protocol) && origin.host === req.headers.host && origin.origin === req.headers.origin;
  } catch { return false; }
}

function context(req,res) {
  const controller = new AbortController();
  res.once('close',()=>controller.abort());
  const range = req.headers.range;
  if (range && !/^bytes=\d*-\d*$/.test(range)) throw new PlaybackError('不支持该 Range 格式',416);
  return {signal:controller.signal,method:req.method,range};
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
  let media = createMedia(state.settings);
  let revision = 1;
  let playbackRequests = 0;

  const snapshot = () => ({playPort:state.playPort,revision,...state.settings,
    url:media ? new URL('all.m3u',media.player).href : ''});

  async function manage(req,res) {
    const path = req.url.startsWith(mount+'/') ? req.url.slice(mount.length) : '';
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/readyz') return send(req,res,200,'ok');
      if (path === '/api/settings' && req.headers['sec-fetch-site'] !== 'cross-site') return json(req,res,200,snapshot());
      const asset = assets.get(path);
      if (asset) return send(req,res,200,asset.body,asset.type,{'Content-Security-Policy':csp});
      return send(req,res,404);
    }
    if (!['/api/settings','/api/check'].includes(path)) return send(req,res,404);
    if (req.method !== 'POST') return send(req,res,405,'','text/plain', {Allow:'POST'});
    if (!sameOrigin(req)) return json(req,res,403,{message:'请从应用中心打开管理页'});
    const data = await bodyJSON(req);
    if (!data || Array.isArray(data) || Object.keys(data).some(key=>!['revision','settings'].includes(key))) {
      throw new PlaybackError('应用设置格式无效',400);
    }
    let settings;
    try { settings = validSettings(data.settings,state.playPort); }
    catch (error) { throw new PlaybackError(error.message,400); }
    if (path === '/api/check') {
      if (!settings.source) throw new PlaybackError('请填写直播源地址',400);
      const result = await createMedia({...settings,enabled:true,player:settings.player || 'http://192.168.0.1/openclaw/apps/iptv-play/'}).check(context(req,res));
      return json(req,res,200,result);
    }
    if (data.revision !== revision) throw new PlaybackError('设置已变化，请刷新后重试',409);
    const next = {...state,settings};
    saveState(next);
    state = next;
    media = createMedia(settings);
    revision++;
    return json(req,res,200,snapshot());
  }

  async function playback(req,res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req,res,405,'','text/plain',{Allow:'GET, HEAD'});
    if (req.url === '/' || req.url === '/health') return send(req,res,200,'电视直播订阅 · 播放入口');
    const current = media;
    if (!current || req.headers.host !== current.player.host) return send(req,res,404);
    const item = req.url.match(/^\/(channel|media)\/([A-Za-z0-9_-]{32})(?:\.(?:m3u8|ts))?$/);
    if (req.url !== '/all.m3u' && !item) return send(req,res,404);
    if (playbackRequests >= 16) return send(req,res,429,'播放请求过多');
    playbackRequests++;
    try {
      const scope = context(req,res);
      const result = item ? await current.resource(item[1],item[2],scope) : await current.playlist(scope);
      if (media !== current) {
        await result.response?.body?.cancel();
        return send(req,res,404);
      }
      if (!result.response) return send(req,res,200,result.body,result.mime);
      const reply = result.response;
      const headers = {...common,'Content-Type':'application/octet-stream'};
      for (const key of ['content-type','content-length','accept-ranges','content-range']) {
        const value = reply.headers.get(key);
        if (value && !(key === 'content-length' && reply.headers.get('content-encoding'))) headers[key] = value;
      }
      res.writeHead(reply.status,headers);
      if (req.method === 'HEAD' || !reply.body) return res.end();
      await pipeline(reply.body,res);
    } finally { playbackRequests--; }
  }

  const make = (handler,sendError) => createServer({headersTimeout:8_000,requestTimeout:12_000,maxHeaderSize:24*1024},(req,res)=>{
    Promise.resolve(handler(req,res)).catch(error=>{
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      sendError(req,res,error instanceof PlaybackError ? error.status : 500,error instanceof PlaybackError ? error.message : '暂时无法完成请求');
    });
  });
  const player = make(playback,send);
  const admin = make(manage,(req,res,status,message)=>json(req,res,status,{message}));
  const close = ()=>{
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
