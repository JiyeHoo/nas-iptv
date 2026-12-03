#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { start } from '../src/server.mjs';

try {
  const { values } = parseArgs({options:{host:{type:'string'},port:{type:'string'},mount:{type:'string'},home:{type:'string'}}});
  const app = await start({ ...values, port: Number(values.port) });
  console.log(`电视直播订阅已启动，管理端口 ${app.adminPort}，播放端口 ${app.playPort}`);
  process.once('SIGTERM', app.close);
  process.once('SIGINT', app.close);
} catch (error) {
  console.error(error.code === 'EADDRINUSE' ? '端口已被占用，请检查应用日志和端口配置' : error.message);
  process.exitCode = 1;
}
