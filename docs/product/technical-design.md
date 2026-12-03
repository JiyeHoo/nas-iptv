# 电视直播订阅 · 技术方案

产品版在现有 NAS App Relay 管理入口下增加浏览器播放器。网页的频道清单、HLS 和分片都从同一应用会话读取。电视继续走独立的局域网入口，无需输入 token。两条入口共用一份频道清单，启停互不影响。首期沿用现有平台安装和转发合同。 [产品需求](./requirements.md)

## 1. 基线与验证边界

基础版已经实现 Node.js 进程、回环管理端口、独立回环播放端口、局域网转发及媒体路径映射。安装归档在 Linux ARM64 与 x64 上通过检查，本地 Relay 模拟环境已走通安装、登录、M3U 和 HLS 分片。现有 `/all.m3u` 和电视播放路由保留。 [当前代码](../../src/server.mjs) · [媒体转发](../../src/media.mjs) · [基础版商店草稿](https://github.com/JiyeHoo/nas-app-store/pull/17)

前次 NE200 私有验证通过试跑网关读到了直播分片，Android FongMi 经 USB 接收两段 1080p H.264/AAC 样本后已出画。产品版网页播放器、家庭 Wi-Fi 的 TV 订阅和 30 分钟并发播放还需要实机验收。

## 2. 端到端结构

```text
管理员浏览器 → Relay 应用会话 → /openclaw/apps/<app-id>/watch
                                 └─ /api/watch（频道、清单、分片）
家庭电视播放器 → Relay 局域网接入 → /openclaw/apps/<player-slug>/all.m3u
                                   └─ /channel 和 /media（清单、分片）
两种入口 → 当前应用的频道索引与源转发 → 用户配置的同源 M3U/HLS 服务
```

- 管理和网页播放沿用 `relay-gateway-session` 与 `stripPrefix: false`。所有资源通过应用挂载路径的相对 URL 构造。首期公开包只带接入程序、浏览器前端与播放器依赖，已获权的片源由使用者提供。
- 电视使用当前播放端口和 `app-native-only` 的 LAN 入口，只收 `GET` 和 `HEAD`。仍需管理员在「接入已有网页」完成一次关联。首版提供复制端口、建议短标识和「打开入口设置」，不持有 Relay 管理密钥。开发须验证 `mobile:false` 以及真实入口的 LAN／中继隔离。 [平台接入约束](../../../nas-app-relay/packages/core/custom-web-app.mjs)
- 两种入口以使用场景区分各自的路径和连接统计。后台只回源用户选择的地址和清单派生的媒体资源，禁止前端为播放请求传任意 URL。目录和代理响应应包含只读的精简信息，源 URL 及查询参数留在服务端和管理员设置页。

## 3. Web 播放器

- 使用 HTML `<video playsinline>`。Safari 等浏览器优先原生 HLS，Chromium 系浏览器在通过 `Hls.isSupported()` 的设备上使用随归档提供的固定版 hls.js，保留 Apache-2.0 许可。构建时锁定依赖版本与完整性，运行时本地加载。两条路径均使用本站的 HLS 地址。浏览器能力不足时显示原因并保留电视接入入口。 [hls.js 上游文档](https://github.com/video-dev/hls.js/tree/master#compatibility)
- 现有 CSP 增加 `media-src 'self' blob:` 供 MSE 使用。hls.js 先以 `enableWorker: false` 做首发性能验证，实测需要 Worker 再明确开放对应策略。目录将直出的 `.ts` 标为 `tvOnly`；网页端验收基线为 HLS 内的 H.264/AAC。源返回特殊编码无法解码时显示可用的降级入口。 [当前 CSP](../../src/server.mjs)
- 首次进入只渲染频道和最近观看提示。用户点击频道时调用 `play()`，处理因浏览器自动播放策略返回的拒绝。自动静音是用户偏好。暂停当前直播时销毁活跃流，重新播放连接当前直播位置。 [浏览器自动播放策略](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay)
- 前端持有一个播放实例及递增 `selectionId`。换台时先取消旧请求、停止下载，销毁旧 hls.js 实例或清除原生 `src`，再挂载新频道。旧事件和延迟的 `play()` 结果无权更改新频道。看电视页面离开或进程退出后释放加载器、计时器和媒体元素。后台切页暂停取流，不额外创建播放器做预热。
- UI 状态依次处理 `idle → loading → live`，可进入 `waiting`、`paused` 或 `error`。支持 `requestVideoFrameCallback` 时以首帧回调结束加载，否则用 `playing` 作为兼容信号。记录用户选台、收到播放清单与首帧三个独立时刻。加载 8 秒提示仍在连接，单次前端等待最多 20 秒；临时网络故障允许一次自动重试，失败后用户可手动重试或换台。 [首帧回调](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- 动画通过前端状态驱动，遮层透明度变化不阻塞选台，动画结束不参与状态判断。变化对读屏器用 `aria-live="polite"` 表达。用 `prefers-reduced-motion` 取消过渡。桌面支持按 Tab 到各控件、Enter 选台，列表可用方向键移动焦点；焦点在搜索框或文本框时不抢键。

## 4. API 与状态

`{{MOUNT_PATH}}` 继续由商店清单传入。路径示例以下均相对于对应入口。

| 入口／接口 | 合约 |
| --- | --- |
| 管理 `GET /watch`、`/tv`、`/settings` | 返回 app shell，直接打开和刷新均可用。`/` 显示「看电视」。末级路径须降级为现有相同会话内的相对链接。 |
| 管理 `GET /api/settings`、`POST /api/settings` | 保留当前字段与同源写校验。增加 `schemaVersion` 或服务端迁移，仅服务端持久化 `source`、`alias`、`player`、`tvEnabled` 和分配端口。兼容旧 `enabled` 字段。配置更新使用 `revision` 处理并发编辑。 |
| 管理 `POST /api/check` | 对候选源读一次 M3U，返回 `count`、`skipped`、`checkedAt` 与明确错误。只检查字段、回源与清单结构。执行结果与草稿关联，清单读取失败不得覆盖已有配置。 |
| 浏览器 `GET /api/channels` | 返回 `catalogRevision`、`updatedAt`、频道列表 `{ id, name, group, tvOnly }`、状态和简明错误码。客户端按名称、分组过滤，频道数据只含显示和选台所需字段。 |
| 浏览器 `GET /api/watch/channel/:id.m3u8`、`GET /api/watch/media/:id` | 走应用中心会话。M3U/HLS 中发给浏览器的 URI 保留管理挂载前缀。允许同会话下 `GET/HEAD`，媒体转发按上游真实返回的 Range 语义响应。 |
| 电视 `GET /all.m3u`、`GET /channel/:id`、`GET /media/:id` | 保持已发布方案 URL 形状，覆盖带原 `.m3u8` 或 `.ts` 后缀的旧路径。要求 `tvEnabled`、正确 LAN Host 与配置好的播放入口。电视媒体 ID 不可用于网页会话路径，网页媒体 ID 不可从电视匿名入口访问。 |

频道目录从 `media.mjs` 的 `createMedia()` 中抽成按源配置管理的共享索引。扫描一次保留顺序、名称和可选 `group-title`，以归一化后的同源 URI 和类型形成稳定 ID，同一源刷新时 URI 未改变便保留收藏。上游切源成功后更新目录版本。网页收藏、最近频道及静音偏好通过带 `appId` 前缀的 `localStorage` 保存，无需修改 NAS 应用中心的账号模型。目录到期时合并并发刷新，刷新失败保留上一份可见目录，显示状态和上次更新时间。

浏览器与电视绑定不同的资源映射作用域，媒体 URL 只回传内部 ID。每个实例保留有界映射，默认考虑每个作用域最多 4,096 个条目，空闲上限 180 秒。关闭电视入口时取消电视代理请求并拒绝新请求，网页继续可用；从已缓存媒体的播放器观察到数秒残留属于缓冲。切换源时清理两个作用域的旧资源映射。源配置及设置文件使用现有私有目录权限和原子替换写入。

## 5. 媒体传输与可诊断性

- 复用现有媒体路径和响应流式转发。保留 `Content-Type`、`Content-Range`、合规的 `Content-Length`；浏览器或电视中断后即取消上游流。清单有效时才重写 HLS 的 URI 行和 URI 属性，包括 `EXT-X-MAP`、`EXT-X-KEY` 和 master playlist 的变体 URI。网页清单生成从当前清单位置可解析的相对 URI，覆盖局域网 Origin 与手机中继 Origin。电视清单使用配置的局域网前缀。
- 按清单读取、媒体首字节和已开始传输后的空闲分别设限。Node.js 的 `server.requestTimeout` 控制接收客户端请求，现有回源 `AbortSignal.timeout` 才会约束上游响应体。保留客户端请求默认防线，实测慢分片及断网后调整回源超时。 [Node.js HTTP 请求超时](https://nodejs.org/api/http.html#serverrequesttimeout)
- 播放接口区分 `401` 应用会话过期、`404` 频道或媒体已失效、`429` 并发保护、`502` 取源或清单失败、`504` 等待超时。用户提示只显示必要信息与重试入口，原始上游地址、账号、嵌入查询参数不得进入页面错误提示、日志或分享截图。
- 首发验收目标为 NE200 上一台网页端加一台电视同时观看。压测分别记录 HLS 请求数、首帧、换台次数、失败分布、进程 CPU 和 RSS。先按实例总量 16 个并发媒体请求、Web 和电视各最多 8 个起步，快速连切后必须回收旧请求，按真机码率和客户端行为调参。产品不把 4K、回看或公网观看纳入验收。

## 6. 实施与上架顺序

| 里程碑 | 可接手的开发内容 | 验证结果 |
| --- | --- | --- |
| M1 · 频道与网页播放 | `src/server.mjs` 增加 app shell 与网页播放 API，`src/media.mjs` 拆共享目录与双入口映射，前端加入播放控制及频道筛选。 | 合成 TS/HLS 验证登录、首帧、两次换台、并发快速选台、缓冲恢复及无声自动播放提示。 |
| M2 · 配置与体验 | 新装向导、三个入口、收藏和偏好、TV 一次性引导、停用回路、断网与无来源反馈、旧版状态迁移。 | 旧设置和 TV 地址升级后可用，关闭电视入口后网页仍播放，移动端列表与工况状态可操作。 |
| M3 · NE200 真机与发布 | 用固定授权片源测试电脑浏览器、手机浏览器和家中真实电视。准备应用截图、包 SHA-256、发布说明及商店清单。 | 双架构 CI、固定版本下载一致、NE200 安装与两端播放实证、LAN/中继边界复核后更新草稿并发布。 |

基础版 Release 保持草稿，商店条目保持 Draft PR。产品版制品和商店版本由开发按已验收的实际版本一起更新。避免覆盖已分发版本的同名资产。 [安装包校验测试](../../test/end-to-end.test.mjs) · [应用商店规范](https://github.com/JiyeHoo/nas-app-store/blob/main/README.md)
