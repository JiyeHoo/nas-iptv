import { BlockList, isIP } from 'node:net';

const nonPublic4 = new BlockList();
for (const [ip,bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4],
]) nonPublic4.addSubnet(ip,bits);

const global6 = new BlockList();
global6.addSubnet('2000::',3,'ipv6');
const nonPublic6 = new BlockList();
for (const [ip,bits] of [['2001::',23], ['2001:db8::',32], ['2002::',16], ['3fff::',20]]) {
  nonPublic6.addSubnet(ip,bits,'ipv6');
}

export function isPrivateIPv4(host) {
  if (isIP(host) !== 4) return false;
  const [a,b] = host.split('.').map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

export function isLocalSource(host) {
  return host === '127.0.0.1' || isPrivateIPv4(host);
}

export function isPublicIP(ip) {
  const family = isIP(ip);
  if (family === 4) return !nonPublic4.check(ip);
  return family === 6 && global6.check(ip,'ipv6') && !nonPublic6.check(ip,'ipv6');
}

export function isPublicSource(hostname) {
  const host = hostname.replace(/^\[|\]$/g,'');
  if (isIP(host)) return isPublicIP(host);
  const name = host.replace(/\.$/,'');
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(name)
    && !/(?:^|\.)(?:localhost|local|home\.arpa)$/i.test(name);
}
