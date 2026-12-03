import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

export const appMount = /^\/openclaw\/apps\/[a-z][a-z0-9-]{0,62}$/;
export const isPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;

function privateIP(host) {
  if (!isIPv4(host)) return false;
  const [a,b] = host.split('.').map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

function httpURL(raw, message, allowLoopback) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\s\x00-\x1f\x7f\\]/.test(raw)) throw new Error(message);
  let url;
  try { url = new URL(raw); } catch { throw new Error(message); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      !(privateIP(url.hostname) || allowLoopback && url.hostname === '127.0.0.1')) throw new Error(message);
  return url;
}

export function validSettings(input, playPort) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['source','alias','player','enabled','sourceName'].includes(key)) ||
      typeof input.enabled !== 'boolean') throw new Error('应用设置格式无效');
  for (const key of ['source','alias','player']) {
    if (typeof input[key] !== 'string') throw new Error('应用地址格式无效');
  }
  const sourceName = input.sourceName ?? '';
  if (typeof sourceName !== 'string' || sourceName.length > 50 || /[\x00-\x1f\x7f]/.test(sourceName)) {
    throw new Error('直播源名称须在 50 字以内');
  }
  const result = {source:'',alias:'',player:'',enabled:input.enabled,sourceName:sourceName.trim()};
  if (input.source) {
    const url = httpURL(input.source,'直播源须是本机或局域网的 HTTP(S) M3U 地址',true);
    if (!/\.m3u8?$/i.test(url.pathname)) throw new Error('直播源应指向 .m3u 或 .m3u8 文件');
    if (url.hostname === '127.0.0.1' && Number(url.port) === playPort) throw new Error('直播源不能指向本应用的播放端口');
    result.source = url.href;
  }
  for (const key of ['alias','player']) {
    if (!input[key]) continue;
    const message = key === 'player' ? '电视入口须是局域网应用转发路径' : '原入口前缀须是局域网应用地址';
    const url = httpURL(input[key],message,false);
    const prefix = url.pathname.replace(/\/$/,'');
    if (!appMount.test(prefix) || url.search) throw new Error(message);
    result[key] = url.origin + prefix + '/';
  }
  if (result.enabled && (!result.source || !result.player)) throw new Error('开启前请填写直播源和电视入口');
  if (result.enabled && result.alias && result.alias === result.player) throw new Error('原入口前缀和电视入口须使用不同的应用标识');
  return result;
}

export function loadState(home) {
  mkdirSync(home,{recursive:true,mode:0o700});
  const path = join(home,'settings.json');
  try {
    const data = JSON.parse(readFileSync(path,'utf8'));
    if (!isPort(data.playPort)) throw new Error('播放端口无效');
    const revision = data.revision ?? 1;
    if (!Number.isSafeInteger(revision) || revision < 1 || ![undefined,2].includes(data.schemaVersion)) throw new Error('设置版本无效');
    return { path, revision, playPort:data.playPort, settings:validSettings(data.settings,data.playPort) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取应用设置，请检查设置文件');
    return {path,revision:1,playPort:0,settings:{source:'',alias:'',player:'',enabled:false,sourceName:''}};
  }
}

export function saveState(state) {
  const temp = `${state.path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp,JSON.stringify({schemaVersion:2,revision:state.revision,playPort:state.playPort,settings:state.settings})+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,state.path);
  } finally { rmSync(temp,{force:true}); }
}
