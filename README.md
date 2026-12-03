# NAS 电视直播订阅

把已有的 M3U/HLS 直播源接到 NAS。在应用中心打开「看电视」即可在浏览器里选台、搜索或收藏，也可以把局域网订阅地址添加到电视或盒子的播放器。

应用适用于 NAS App Relay 的通用应用商店，目标环境为有 Node.js 24.9 或更新版本的 Linux ARM64 或 x64。应用由 NAS App Relay 管理启停。直播节目与取流服务由用户自行准备。本应用仓库、安装包和商店索引均只提供接入程序。

## 使用

1. 从应用商店安装「电视直播订阅」，在「我的应用」打开管理页。
2. 在「看电视」点「添加直播源」，填写已运行的本机或局域网 M3U 地址。同一容器内的 ysp-live 示例为 `http://127.0.0.1:8767/all.m3u`。如果清单的频道地址带旧应用中心前缀，展开高级项填入该前缀。
3. 「保存并看电视」后选台。网页使用应用中心的原有会话，优先播放 H.264/AAC HLS。标为「仅电视端」的原始媒体流可交给电视播放器。
4. 如果还要接入电视，打开「电视接入」。按页面引导在「应用中心 → 接入已有网页」关联播放端口，短标识可填 `iptv-play`。登录方式选「使用应用自带的登录页」，只启用局域网。播放端口由系统分配，同一安装的重启和升级会沿用。
5. 回到「电视接入」，填入生成的局域网应用地址并开启电视订阅。把 M3U 地址粘贴到电视播放器，选台试播。

支持本机 `127.0.0.1` 和局域网私有 IPv4 的 HTTP(S) M3U/HLS 源，播放资源来自同一源。清单中的第三方频道和标识图片、EPG 会跳过。检测直播源只检查清单及频道目录。实际出画取决于源、网络和播放器。将播放入口限制于可信家庭网络，因为同一局域网的设备可通过该地址读到订阅。

需要停用时，在「电视接入」关闭订阅。网页仍可继续使用。卸载时，也可以把用于播放的「接入已有网页」条目取消关联。

## 开发与构建

```sh
npm test
mkdir -p dist
COPYFILE_DISABLE=1 tar --format ustar -czf dist/nas-iptv-linux-v1.1.0.tar.gz \
  bin src package.json LICENSE LICENSE.hls.js LICENSE.Apache-2.0
(cd dist && shasum -a 256 nas-iptv-linux-v1.1.0.tar.gz > SHA256SUMS)
```

安装包适用 Linux ARM64 和 x64，入口为 `bin/nas-iptv.mjs`。管理面与播放端口均只绑定 `127.0.0.1`，配置保存在 Relay 的应用私有目录中。新增播放入口使用应用中心现有的局域网转发。

`src/vendor/hls.min.js` 为 `hls.js@1.7.4` 的 `dist/hls.light.min.js`，SHA-256 为 `482cccb3a224554f64d8c2cf0d335dba4a3819bdb726afbfddfe15de4c277d82`。播放器随包离线提供。 [hls.js](https://github.com/video-dev/hls.js/releases/tag/v1.7.4)
