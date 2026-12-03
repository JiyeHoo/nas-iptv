import { createHash } from 'node:crypto';

const mime = 'application/vnd.apple.mpegurl; charset=utf-8';
const maxPlaylistBytes = 1024 * 1024;
const maxChannels = 1024;
const maxResources = 4096;
const resourceTtl = 180_000;
const mediaExtensions = /\.(?:ts|m4s|mp4|aac|mp3|m4a|key|vtt|webvtt)$/i;
const hlsExtensions = /\.m3u8?$/i;

export class PlaybackError extends Error {
  constructor(message,status=502) { super(message); this.status = status; }
}

async function getUpstream(url, context, {method='GET',range} = {}) {
  try {
    const signal = AbortSignal.any([context.signal,AbortSignal.timeout(method === 'HEAD' ? 15_000 : 30_000)]);
    const response = await fetch(url,{method,signal,redirect:'error',headers:range ? {Range:range} : {}});
    if (!response.ok && response.status !== 416) {
      await response.body?.cancel();
      throw new PlaybackError(`直播源响应 HTTP ${response.status}`);
    }
    return response;
  } catch (error) {
    if (error instanceof PlaybackError) throw error;
    if (error.name === 'TimeoutError') throw new PlaybackError('直播源响应超时',504);
    throw new PlaybackError('直播源暂时无法访问');
  }
}

async function readPlaylist(url, context) {
  const response = await getUpstream(url,context);
  const data = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxPlaylistBytes) throw new PlaybackError('直播清单超过 1 MiB');
      data.push(chunk);
    }
  } catch (error) {
    if (error instanceof PlaybackError) throw error;
    throw new PlaybackError('读取直播清单失败');
  }
  const text = Buffer.concat(data).toString('utf8').replace(/^\ufeff/,'');
  if (!/^#EXTM3U(?:[\s\r\n]|$)/.test(text)) throw new PlaybackError('直播源没有返回有效的 M3U 清单');
  return text;
}

function resourceURL(ref, base, source, alias) {
  if (!ref || ref.length > 8192 || /[\x00-\x20\x7f\\]/.test(ref)) return null;
  let url;
  try { url = new URL(ref,base); } catch { return null; }
  if (url.username || url.password || url.hash || /%(?:25|2e|2f|5c)/i.test(url.pathname)) return null;
  if (alias && url.pathname.startsWith(alias.pathname) && (url.origin === alias.origin || url.origin === source.origin)) {
    url = new URL('/'+url.pathname.slice(alias.pathname.length)+url.search,source.origin);
  }
  if (url.origin !== source.origin) return null;
  if (hlsExtensions.test(url.pathname)) return {url,kind:'playlist'};
  if (mediaExtensions.test(url.pathname)) return {url,kind:'media'};
  return null;
}

function channelName(line) {
  const title = line.match(/^#EXTINF:(?:"[^"]*"|[^,"])*,(.*)$/i)?.[1];
  return title?.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,100) || '直播频道';
}

function keyOf(kind,url) {
  return createHash('sha256').update(`${kind}\n${url.href}`).digest('base64url').slice(0,32);
}

export function createMedia(settings) {
  if (!settings.enabled) return null;
  const source = new URL(settings.source);
  const alias = settings.alias ? new URL(settings.alias) : null;
  const player = new URL(settings.player);
  let channels = new Map();
  const resources = new Map();

  async function loadChannels(context) {
    const text = await readPlaylist(source,context);
    const next = new Map();
    let skipped = 0;
    if (/^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE):/m.test(text)) {
      next.set(keyOf('playlist',source),{kind:'playlist',url:source,name:'直播频道'});
    } else {
      let name = '直播频道';
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (/^#EXTINF:/i.test(line)) name = channelName(line);
        if (line.startsWith('#')) continue;
        const target = resourceURL(line,source,source,alias);
        if (target && next.size < maxChannels) next.set(keyOf(target.kind,target.url),{...target,name});
        else skipped++;
        name = '直播频道';
      }
    }
    if (!next.size) throw new PlaybackError('清单没有可播放的同源频道');
    channels = next;
    return {count:next.size,skipped};
  }

  function signResource(ref,base) {
    const target = resourceURL(ref,base,source,alias);
    if (!target) throw new PlaybackError('清单包含外部或不支持的媒体地址');
    const id = keyOf(target.kind,target.url);
    resources.delete(id);
    resources.set(id,{...target,until:Date.now()+resourceTtl});
    if (resources.size > maxResources) resources.delete(resources.keys().next().value);
    return new URL('media/'+id,player).href;
  }

  function rewriteHls(text,base) {
    return text.split(/\r?\n/).map(raw => {
      const line = raw.trim();
      if (!line) return '';
      if (!line.startsWith('#')) return signResource(line,base);
      if (/^#EXT-X-(?:DEFINE|CONTENT-STEERING):/i.test(line)) throw new PlaybackError('直播清单使用了暂未支持的 HLS 功能');
      if (!/(?:[:,])(?:[A-Z-]*URI)=/i.test(line)) return line;
      const rewritten = line.replace(/([:,])([A-Z-]*URI)="([^"]+)"/gi,(_,prefix,key,ref) => `${prefix}${key}="${signResource(ref,base)}"`);
      if (rewritten === line) throw new PlaybackError('直播清单的媒体地址格式无效');
      return rewritten;
    }).join('\n');
  }

  return {
    player,
    check:loadChannels,
    async playlist(context) {
      await loadChannels(context);
      const lines = ['#EXTM3U'];
      for (const [id,entry] of channels) {
        lines.push(`#EXTINF:-1,${entry.name}`, new URL('channel/'+id+(entry.kind === 'playlist' ? '.m3u8' : '.ts'),player).href);
      }
      return {mime,body:lines.join('\n')+'\n'};
    },
    async resource(type,id,context) {
      if (type === 'channel' && !channels.has(id)) await loadChannels(context);
      const target = type === 'channel' ? channels.get(id) : resources.get(id);
      if (!target || target.until && target.until < Date.now()) {
        if (type === 'media') resources.delete(id);
        throw new PlaybackError('媒体地址已失效，请刷新订阅',404);
      }
      if (target.kind === 'media') return { response:await getUpstream(target.url,context,context) };
      return {mime,body:rewriteHls(await readPlaylist(target.url,context),target.url)};
    }
  };
}
