import assert from 'node:assert/strict';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { publicRequest } from '../src/public-upstream.mjs';
import { validSettings } from '../src/settings.mjs';
import { isPublicIP } from '../src/source-address.mjs';

test('GitHub Raw is a valid source and the old LAN alias is cleared',()=>{
  const source = 'https://raw.githubusercontent.com/example/live/main/all.m3u';
  const settings = {source,alias:'http://192.168.1.20:8080/openclaw/apps/live/',player:'',enabled:false};
  assert.equal(validSettings(settings,18000).source,source);
  assert.equal(validSettings(settings,18000).alias,'');
  assert.throws(()=>validSettings({...settings,source:'http://169.254.169.254/live.m3u'},18000));
});

test('a public hostname cannot connect through a DNS answer for a local network',async t=>{
  assert.equal(isPublicIP('8.8.8.8'),true);
  assert.equal(isPublicIP('2606:4700::1111'),true);
  for (const address of ['127.0.0.1','100.64.1.2','192.168.1.20','::1','::ffff:192.168.1.20','fc00::1']) {
    assert.equal(isPublicIP(address),false,address);
  }
  const resolve = t.mock.method(dns,'lookup',(_host,_options,callback)=>{
    queueMicrotask(()=>callback(null,[{address:'192.168.1.20',family:4}]));
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(publicRequest(new URL('http://public.example/list.m3u'),{
      method:'GET',signal:AbortSignal.timeout(1000),
    }),{code:'SOURCE_ADDRESS_BLOCKED'});
    assert.equal(resolve.mock.callCount(),1);
  } finally {
    resolve.mock.restore();
    syncBuiltinESMExports();
  }
});
