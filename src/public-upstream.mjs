import { lookup } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { isPublicIP, isPublicSource } from './source-address.mjs';

function blockedAddress() {
  return Object.assign(new Error('Public source must resolve to a public address'),{code:'SOURCE_ADDRESS_BLOCKED'});
}

// The socket connects to an address returned by this lookup, so a second DNS
// resolution cannot change the destination after validation.
function publicLookup(host,options,callback) {
  lookup(host,{all:true,family:options.family},(error,answers)=>{
    if (error) return callback(error);
    const addresses = answers.filter(record=>isPublicIP(record.address));
    if (!addresses.length) return callback(blockedAddress());
    if (options.all) return callback(null,addresses);
    callback(null,addresses[0].address,addresses[0].family);
  });
}

const httpAgent = new HttpAgent({keepAlive:true,maxSockets:16,maxFreeSockets:4,lookup:publicLookup});
const httpsAgent = new HttpsAgent({keepAlive:true,maxSockets:16,maxFreeSockets:4,lookup:publicLookup});
const redirects = new Set([301,302,303,307,308]);

function request(url,{method,signal,range}) {
  const secure = url.protocol === 'https:';
  return new Promise((resolve,reject)=>{
    const client = (secure ? httpsRequest : httpRequest)(url,{
      method,signal,agent:secure ? httpsAgent : httpAgent,
      headers:{'Accept-Encoding':'identity',...(range && {Range:range})},
    },resolve);
    client.once('error',reject);
    client.end();
  });
}

export async function publicRequest(start,options) {
  let url = start;
  for (let hop=0;;hop++) {
    if (!['http:','https:'].includes(url.protocol) || !isPublicSource(url.hostname) || url.username || url.password || url.hash) {
      throw blockedAddress();
    }
    const incoming = await request(url,options);
    const {statusCode:status,headers} = incoming;
    if (redirects.has(status)) {
      incoming.destroy();
      if (!headers.location || hop === 5) throw new Error('Invalid upstream redirect');
      url = new URL(headers.location,url);
      continue;
    }
    if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
      incoming.destroy();
      throw new Error('Unexpected upstream content encoding');
    }
    const body = options.method === 'HEAD' ? null : Readable.toWeb(incoming);
    if (!body) incoming.resume();
    return {
      url,
      response:{body,status,ok:status>=200 && status<300,headers:{get:key=>headers[key] ?? null}},
    };
  }
}
