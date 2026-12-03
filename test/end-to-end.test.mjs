import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';

const root='/openclaw/apps/nas-iptv';
const published='http://192.168.1.20:8080/openclaw/apps/iptv-play/';
const alias='http://192.168.1.20:8080/openclaw/apps/ysp-live/';
const lanHost=new URL(published).host;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'nas-iptv-test-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const source = createServer((req,res)=>{
    if(req.url==='/all.m3u') return res.end(`#EXTM3U\n#EXTINF:-1 group-title="广播,电视",新闻频道\n${alias}news.m3u8\n#EXTINF:-1,原始流\n/raw.ts\n#EXTINF:-1,其他站点\nhttps://example.invalid/live.m3u8\n`);
    if(req.url==='/news.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\n/openclaw/apps/ysp-live/live-segment.ts?id=internal\n');
    if(req.url==='/live-segment.ts?id=internal' && req.headers.range==='bytes=1-2') {
      return res.writeHead(206,{'Content-Type':'video/mp2t','Content-Range':'bytes 1-2/4'}).end('23');
    }
    if (req.url==='/missing.m3u') return res.writeHead(302,{Location:'http://example.invalid/'}).end();
    res.writeHead(404).end();
  });
  await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
  t.after(()=>{source.close();source.closeAllConnections()});
  const reservation=createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  const options={host:'127.0.0.1',port,mount:root,home};
  const app=await start(options);
  t.after(app.close);
  const origin=`http://127.0.0.1:${app.adminPort}`;
  const management=(action='settings',settings,revision=1,originHeader=origin)=>{
    const headers = {Connection:'close'};
    if (!settings) return fetch(`${origin}${root}/api/${action}`,{headers});
    return fetch(`${origin}${root}/api/${action}`,{method:'POST',headers:{...headers,Origin:originHeader,'Content-Type':'application/json'},
      body:JSON.stringify({settings,revision})});
  };
  const play=(path,headers={})=>new Promise((resolve,reject)=>{
    get({host:'127.0.0.1',port:app.playPort,path,headers:{Host:lanHost,...headers}},async res=>{
      try {
        const chunks=[];
        for await (const chunk of res) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers}));
      } catch (error) { reject(error); }
    }).once('error',reject);
  });
  const web=(path,headers={})=>fetch(origin+path,{headers:{Connection:'close',...headers}});
  return {app,options,management,play,web,source:`http://127.0.0.1:${source.address().port}/all.m3u`};
}

test('Relay management enables a LAN subscription and only serves mapped media resources',async t=>{
  const {source,management,play}=await fixture(t);
  assert.equal((await play('/all.m3u')).status,404);
  const settings={source,alias,player:published,enabled:true};
  assert.equal((await management('settings',settings,1,'https://outside.invalid')).status,403);
  assert.equal((await management('check',settings)).status,200);
  const saved=await management('settings',settings);
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).url,published+'all.m3u');
  assert.equal((await management('settings',settings)).status,409);

  assert.equal((await play('/all.m3u',{Host:'127.0.0.1:5050'})).status,404);
  const feedResponse=await play('/all.m3u');
  assert.equal(feedResponse.status,200);
  const feed=await feedResponse.text();
  assert.match(feed,/新闻频道/);
  assert.doesNotMatch(feed,/其他站点|example.invalid/);
  const channel=feed.split('\n').find(line=>line.startsWith(published)).slice(published.length);
  const hlsResponse=await play('/'+channel);
  assert.equal(hlsResponse.status,200);
  const hls=await hlsResponse.text();
  assert.match(hls,/#EXT-X-MAP:URI="http:\/\/192\.168\.1\.20:8080\/openclaw\/apps\/iptv-play\/media\//);
  assert.doesNotMatch(hls,/id=internal|ysp-live\/live-segment/);
  const segment=hls.split('\n').find(line=>line.startsWith(published)).slice(published.length);
  const video=await play('/'+segment,{Range:'bytes=1-2'});
  assert.equal(video.status,206);
  assert.equal(video.headers.get('content-range'),'bytes 1-2/4');
  assert.equal(await video.text(),'23');
  assert.equal((await play('/live-segment.ts?id=forged')).status,404);
  assert.equal((await management('settings',{...settings,enabled:false},2)).status,200);
  assert.equal((await play('/'+segment)).status,404);
});

test('a v1.0 settings file preserves its playback port and settings on upgrade',async t=>{
  const {app,options,source,management}=await fixture(t);
  const settings={source,alias,player:published,enabled:true};
  assert.equal((await management('check',{...settings,source:source.replace('all.m3u','missing.m3u')})).status,502);
  assert.equal((await management('settings',settings)).status,200);
  app.close();
  const filename=join(options.home,'settings.json');
  const legacy=JSON.parse(await readFile(filename,'utf8'));
  await writeFile(filename,JSON.stringify({playPort:legacy.playPort,settings}));
  const next=await start(options);
  t.after(next.close);
  assert.equal(next.playPort,app.playPort);
  assert.equal((await management()).status,200);
  assert.equal((await (await management()).json()).url,published+'all.m3u');
});

test('Web uses relative HLS addresses and is independent of token-free TV playback',async t=>{
  const {source,management,play,web}=await fixture(t);
  const settings={source,alias,player:published,enabled:false};
  assert.equal((await management('settings',settings)).status,200);
  assert.equal((await play('/all.m3u')).status,404);

  const shell=await web(root+'/watch');
  assert.match(shell.headers.get('content-security-policy'),/media-src 'self' blob:/);
  assert.match(await shell.text(),/<video[^>]+playsinline/);
  assert.equal((await web(root+'/hls.min.js')).status,200);
  assert.equal((await web(root+'/api/channels',{'Sec-Fetch-Site':'cross-site'})).status,404);
  const listing=await (await web(root+'/api/channels')).json();
  assert.equal(listing.skipped,1);
  const [news,raw]=listing.channels;
  assert.equal(news.group,'广播,电视');
  assert.equal(raw.tvOnly,true);
  assert.doesNotMatch(JSON.stringify(listing),/http:/);
  assert.equal((await web(root+'/api/watch/channel/'+raw.id+'.m3u8')).status,415);

  const channelPath=root+'/api/watch/channel/'+news.id+'.m3u8';
  const hls=await (await web(channelPath)).text();
  assert.match(hls,/#EXT-X-MAP:URI="\.\.\/media\//);
  const resource=hls.split('\n').find(line=>line.startsWith('../media/'));
  const servedPath=new URL(resource,'http://localhost'+channelPath).pathname;
  const segment=await web(servedPath,{Range:'bytes=1-2'});
  assert.equal(segment.status,206);
  assert.equal(await segment.text(),'23');

  const changed=await management('settings',{...settings,source:source.replace('all.m3u','missing.m3u')},2);
  assert.equal(changed.status,502);
  assert.equal((await (await management()).json()).source,source);
  assert.equal((await management('settings',{...settings,enabled:true},2)).status,200);
  assert.equal((await play('/all.m3u')).status,200);
  assert.equal((await play(resource.slice(2),{Range:'bytes=1-2'})).status,404);
  assert.equal((await management('settings',settings,3)).status,200);
  assert.equal((await play('/all.m3u')).status,404);
  assert.equal((await web(servedPath,{Range:'bytes=1-2'})).status,206);
});
