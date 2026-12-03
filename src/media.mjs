import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { Transform } from 'node:stream';
import { isLocalSource, isPublicSource } from './source-address.mjs';
import { publicRequest } from './public-upstream.mjs';

const mime = 'application/vnd.apple.mpegurl; charset=utf-8';
const maxPlaylistBytes = 1024 * 1024;
const maxChannels = 1024;
const maxResources = 4096;
const resourceTtl = 180_000;
const catalogTtl = 30_000;
const errorTtl = 5_000;
const mediaExtensions = /\.(?:ts|m4s|mp4|aac|mp3|m4a|key|vtt|webvtt)$/i;
const hlsExtensions = /\.m3u8?$/i;

export class PlaybackError extends Error {
  constructor(message,status=502,code='SOURCE_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function getUpstream(url, scope, context, {method='GET',range,timeout=15_000}={}) {
  const headersTimer = new AbortController();
  const timer = setTimeout(()=>headersTimer.abort(new DOMException('Timed out','TimeoutError')),timeout);
  timer.unref();
  const signal = AbortSignal.any([context.signal,headersTimer.signal]);
  try {
    const result = scope.public
      ? await publicRequest(url,{method,range,signal})
      : {url,response:await fetch(url,{method,signal,redirect:'error',headers:range ? {Range:range} : {}})};
    const {response} = result;
    if (!response.ok && response.status !== 416) {
      await response.body?.cancel();
      throw new PlaybackError('直播源响应 HTTP '+response.status,502,'SOURCE_HTTP');
    }
    return result;
  } catch (error) {
    if (error instanceof PlaybackError) throw error;
    if (error.code === 'SOURCE_ADDRESS_BLOCKED') throw new PlaybackError('公网直播源不能访问本机或局域网地址',502,error.code);
    if (headersTimer.signal.aborted || error.name === 'TimeoutError') throw new PlaybackError('直播源响应超时',504,'SOURCE_TIMEOUT');
    throw new PlaybackError('直播源暂时无法访问',502,'SOURCE_UNREACHABLE');
  } finally { clearTimeout(timer); }
}

async function readPlaylist(url, scope, context) {
  const timeout = AbortSignal.timeout(15_000);
  const result = await getUpstream(url,scope,{signal:AbortSignal.any([context.signal,timeout])});
  const {response} = result;
  const data = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxPlaylistBytes) throw new PlaybackError('直播清单超过 1 MiB',502,'PLAYLIST_TOO_LARGE');
      data.push(chunk);
    }
  } catch (error) {
    if (error instanceof PlaybackError) throw error;
    if (timeout.aborted) throw new PlaybackError('读取直播清单超时',504,'SOURCE_TIMEOUT');
    throw new PlaybackError('读取直播清单失败',502,'SOURCE_UNREACHABLE');
  }
  const text = Buffer.concat(data).toString('utf8').replace(/^\ufeff/,'');
  if (!/^#EXTM3U(?:[\s\r\n]|$)/.test(text)) throw new PlaybackError('直播源没有返回有效的 M3U 清单',502,'PLAYLIST_INVALID');
  return {text,url:result.url};
}

// This timer measures time between bytes, rather than limiting the lifetime of a live response.
export function mediaIdleTimer() {
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(()=>stream.destroy(new PlaybackError('媒体传输超时',504,'SOURCE_TIMEOUT')),20_000);
    timer.unref();
  };
  const stream = new Transform({ transform(chunk,_encoding,done) { reset(); done(null,chunk); } });
  stream.once('close',()=>clearTimeout(timer));
  reset();
  return stream;
}

function resourceURL(ref,base,scope) {
  const {source,alias} = scope;
  if (!ref || ref.length > 8192 || /[\x00-\x20\x7f\\]/.test(ref)) return null;
  let url;
  try { url = new URL(ref,base); } catch { return null; }
  if (url.username || url.password || url.hash || /%(?:25|2e|2f|5c)/i.test(url.pathname)) return null;
  if (alias && url.pathname.startsWith(alias.pathname) && (url.origin === alias.origin || url.origin === source.origin)) {
    const path = url.pathname.slice(alias.pathname.length);
    if (path.startsWith('/')) return null;
    url = new URL('/'+path+url.search,source.origin);
  }
  if (scope.public) {
    if (!['http:','https:'].includes(url.protocol) || !isPublicSource(url.hostname)) return null;
  } else if (url.origin !== source.origin) return null;
  if (hlsExtensions.test(url.pathname)) return {url,kind:'playlist'};
  if (mediaExtensions.test(url.pathname)) return {url,kind:'media'};
  return null;
}

const sanitize = (value,max) => (value ?? '').replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,max);
function channelLabels(line) {
  const fields = line.match(/^#EXTINF:((?:"[^"]*"|[^,"])*),(.*)$/i);
  return {name:sanitize(fields?.[2],100) || '直播频道',
    group:sanitize(fields?.[1].match(/(?:^|\s)group-title="([^"]*)"/i)?.[1],60)};
}

function keyOf(kind,url) {
  return createHash('sha256').update(kind+'\n'+url.href).digest('base64url').slice(0,32);
}

function parseCatalog({text,url},scope) {
  const {source} = scope;
  const next = new Map();
  let skipped = 0;
  if (/^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE):/m.test(text)) {
    next.set(keyOf('playlist',source),{kind:'playlist',url:source,name:'直播频道',group:''});
  } else {
    let label = channelLabels('');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (/^#EXTINF:/i.test(line)) label = channelLabels(line);
      if (line.startsWith('#')) continue;
      const target = resourceURL(line,url,scope);
      if (target && next.size < maxChannels) next.set(keyOf(target.kind,target.url),{...target,...label});
      else skipped++;
      label = channelLabels('');
    }
  }
  if (!next.size) throw new PlaybackError('清单没有可识别的播放地址',502,'PLAYLIST_EMPTY');
  return {entries:next,count:next.size,skipped};
}

export function createCatalog({source:address,alias:prefix}) {
  const source = new URL(address);
  const scope = {source,alias:prefix ? new URL(prefix) : null,public:!isLocalSource(source.hostname)};
  const lifecycle = new AbortController();
  let last;
  let lastError;
  let updatedAt = 0;
  let lastAttempt = 0;
  let pending;

  function refresh() {
    if (pending) return pending;
    const now = Date.now();
    if (lastError && now-lastAttempt < errorTtl) return last ? Promise.resolve(last) : Promise.reject(lastError);
    if (last && !lastError && now-updatedAt < catalogTtl) return Promise.resolve(last);
    lastAttempt = now;
    pending = readPlaylist(source,scope,lifecycle).then(playlist=>{
      last = parseCatalog(playlist,scope);
      updatedAt = Date.now();
      lastError = undefined;
      return last;
    }).catch(error=>{
      lastError = error;
      if (last) return last;
      throw error;
    }).finally(()=>{ pending = undefined; });
    return pending;
  }

  const diagnostic = () => ({
    status:lastError ? (last ? 'stale' : 'error') : (last ? 'ready' : 'empty'),
    updatedAt:updatedAt ? new Date(updatedAt).toISOString() : null,
    ...(lastError && {error:{code:lastError.code,message:lastError.message}}),
  });

  return {
    scope,refresh,diagnostic,
    async directory() {
      try {
        const {entries,count,skipped} = await refresh();
        return {...diagnostic(),count,skipped,catalogRevision:String(updatedAt),
          channels:[...entries].map(([id,{name,group,kind}])=>({id,name,group,tvOnly:kind==='media'}))};
      } catch { return {...diagnostic(),count:0,skipped:0,catalogRevision:null,channels:[]}; }
    },
    close:()=>lifecycle.abort(),
  };
}

export function createMedia(catalog,{player,base}) {
  const {scope} = catalog;
  const isWeb = !player;
  const resources = new Map();
  const lifecycle = new AbortController();
  const file = (type,id,kind) => type+'/'+id+(kind === 'playlist' ? '.m3u8' : type === 'channel' ? '.ts' : '');
  const address = (type,id,kind,from) => {
    const path = file(type,id,kind);
    return isWeb ? posix.relative(posix.dirname(from),base+path) : new URL(path,player).href;
  };

  function signResource(ref,upstream,from) {
    const target = resourceURL(ref,upstream,scope);
    if (!target) throw new PlaybackError('清单包含不支持的媒体地址',502,'MEDIA_UNSUPPORTED');
    const id = keyOf((isWeb?'web:':'tv:')+target.kind,target.url);
    resources.delete(id);
    resources.set(id,{...target,until:Date.now()+resourceTtl});
    if (resources.size > maxResources) resources.delete(resources.keys().next().value);
    return address('media',id,target.kind,from);
  }

  function rewriteHls(text,upstream,from) {
    return text.split(/\r?\n/).map(raw=>{
      const line = raw.trim();
      if (!line) return '';
      if (!line.startsWith('#')) return signResource(line,upstream,from);
      if (/^#EXT-X-(?:DEFINE|CONTENT-STEERING):/i.test(line)) throw new PlaybackError('直播清单使用了暂未支持的 HLS 功能',502,'MEDIA_UNSUPPORTED');
      if (!/(?:[:,])(?:[A-Z-]*URI)=/i.test(line)) return line;
      // Check the remaining attribute list after replacing each quoted URI.
      const attr = /([:,])([A-Z-]*URI)="([^"]+)"/gi;
      if (/(?:[:,])(?:[A-Z-]*URI)=/i.test(line.replace(attr,''))) throw new PlaybackError('直播清单的媒体地址格式无效',502,'PLAYLIST_INVALID');
      return line.replace(attr,(_,prefix,key,ref)=>prefix+key+'="'+signResource(ref,upstream,from)+'"');
    }).join('\n');
  }

  return {
    player,
    signal:lifecycle.signal,
    close:()=>lifecycle.abort(),
    async playlist() {
      const {entries} = await catalog.refresh();
      const lines = ['#EXTM3U'];
      for (const [id,entry] of entries) {
        const group = entry.group ? ' group-title="'+entry.group.replaceAll('"','')+'"' : '';
        lines.push('#EXTINF:-1'+group+','+entry.name,address('channel',id,entry.kind,'/all.m3u'));
      }
      return {mime,body:lines.join('\n')+'\n'};
    },
    async resource(type,id,context,from) {
      const target = type === 'channel' ? (await catalog.refresh()).entries.get(id) : resources.get(id);
      if (!target || target.until && target.until < Date.now()) {
        if (type === 'media') resources.delete(id);
        throw new PlaybackError('媒体地址已失效，请刷新订阅',404,'MEDIA_EXPIRED');
      }
      if (isWeb && type === 'channel' && target.kind !== 'playlist') throw new PlaybackError('此频道请用电视播放器观看',415,'TV_ONLY');
      if (target.kind === 'media') return getUpstream(target.url,scope,context,{...context,timeout:20_000});
      const playlist = await readPlaylist(target.url,scope,context);
      return {mime,body:rewriteHls(playlist.text,playlist.url,from)};
    }
  };
}
