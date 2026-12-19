# PureYTB —— 在 OBS 里切换 YouTube 和 TwitCasting 直播

用 `ytl live <链接>` 开播，直播中用 `ytl <链接>` 在 YouTube 和 TwitCasting 之间换源。两个平台共用原来的 OBS 横屏、竖屏浏览器源和字幕，无需改地址。

```
ytl https://www.youtube.com/live/xxxxxxxxxxx     ← 命令行切台
        │
        ▼
本地控制服务 127.0.0.1:8765（Node，无需 npm install）
        │  SSE 推送
        ▼
OBS 浏览器源 http://127.0.0.1:8765/   ← 地址永远不变，画面当场换掉
```

## 一键开播、换源和关播

在本机的 PowerShell 或 CMD 中执行。把示例里的 ID 换成实际视频 ID，也可以用完整链接。链接含有 `&` 时请加双引号。

```bat
ytl live "https://www.youtube.com/live/xxxxxxxxxxx" --auto-stop
ytl yyyyyyyyyyy
ytl stop
```

首次开播会启动本地播放器，识别视频方向，打开或复用 OBS，自动找到对应的场景和浏览器源。OBS 内的播放器确认正在播放后，才会调用 B 站脚本的「开始直播并复制推流码」。终端看到 OBS 正在发送数据后才报告推流成功。B 站脚本会像手动点击时一样把推流码写入剪贴板。

| 用途 | 命令 |
| --- | --- |
| 开播 | `ytl live 视频ID` |
| 开播并在原直播结束后自动下播 | `ytl live 视频ID --auto-stop` |
| 直播中换源 | `ytl 新视频ID` |
| 换源并启用或取消自动下播 | `ytl 新视频ID --auto-stop` 或 `ytl 新视频ID --no-auto-stop` |
| 查看播放目标和自动下播状态 | `ytl status` |
| 停推、结束 B 站直播并清空播放目标 | `ytl stop` |
| 只预演画面和分辨率 | `ytl live 视频ID --preview` |
| 检查已经打开的 OBS 和脚本 | `ytl check` |
| 指定单场方向，跳过自动识别 | `ytl live 视频ID --portrait` 或 `ytl live 视频ID --landscape` |
| 直播中手动指定方向 | `ytl 新视频ID --portrait` 或 `ytl 新视频ID --landscape` |

- **开播前**，横屏使用 1920×1080，竖屏使用 1080×1920。预演也会实际调整 OBS 的画布、输出和源，但不会开播。OBS 改画布时会按自身规则调整其他场景的布局。
- **直播中**，`ytl 新视频ID` 和 `ytl live 新视频ID` 都会按对应的 OBS 浏览器源尺寸调整输出。横屏 720p 换到横屏 1080p 时，只要 OBS 已输出 1920×1080，就持续推流。横竖屏互换时，先等新源开始播放，再短暂停推，调整画布和输出，并沿用当前推流配置恢复发送。期间脚本暂时关闭 B 站开关播联动，恢复后还原原设置。观众可能看到短暂缓冲。
- **切换失败时**，录制、回放缓存或虚拟摄像机占用画布，或 OBS 缺少新版切换热键，命令会在换源前提示。若分辨率设置失败，程序会尝试按原尺寸恢复推流。若提示未确认恢复，请立即检查 OBS 和直播间。切换期间请等命令完成再操作。
- **普通预览**，未推流时 `ytl <链接>` 只切播放器，不启动 OBS。只有显式的 `ytl live` 可以开播。YouTube 普通视频、可播放的回放也能作为单场输入，请确认链接。频道形式如 `ytl live "@频道名/live"` 要求当前有直播，后续后台频道跟随只更新播放器。
- **关播**，保持 OBS 打开并选中用于转播的场景，执行 `ytl stop`。命令会等待 OBS 停推，再检查 B 站脚本当前登录账号的直播间。即使 OBS 已经停推，房间仍在直播时也会调用「结束直播」。如果原脚本已联动下播，会跳过重复请求。
- **关播结果**，确认 OBS 已停推且 B 站已下播后，才清空播放目标和频道跟随。OBS 和本地控制服务会保留。若未确认下播，请检查 B 站直播间，必要时用原脚本结束直播。`ytl off` 仅清空播放器，`ytl shutdown` 仅停止本地服务。

### TwitCasting 公开直播

将示例中的 `c:example` 换成主播主页路径，保留实际的 `c:` 或 `g:` 前缀。请粘贴完整链接，裸 ID 和 `@频道名` 仍按 YouTube 处理。

| 用途 | 命令 |
| --- | --- |
| 在 OBS 里预演，不开播 | `ytl live "https://twitcasting.tv/c:example" --preview` |
| 用主播当前直播开播并监测结束 | `ytl live "https://twitcasting.tv/c:example" --auto-stop` |
| 直播中换到指定场次 | `ytl "https://twitcasting.tv/c:example/movie/123456789"` |
| 手动指定为竖屏 | `ytl live "https://twitcasting.tv/c:example" --portrait` |
| 换回 YouTube | `ytl "https://www.youtube.com/live/xxxxxxxxxxx"` |

- **主播主页**要求当前已开播。播放期间如果同一主播短时间内重开，程序会尝试接续方向相同的新场次。只在距上次确认直播中不超过 90 秒且尚未关播时尝试。新场次方向变化或无法核实时，重新运行 `ytl "<主播主页>"` 换源。
- **单场链接**只播指定场次。已结束的场次不会自动跳到主播的新直播。输入离线或不匹配的链接时，保留当前播放目标。
- 支持可公开播放的 HLS 视频直播。暂不支持回放、纯音频电台、密码房、会员或付费内容。控制服务通过 TwitCasting 网页的公开接口查询直播，该接口可能随平台更新而变化。
- 本地服务中转直播清单和分片。上游临时地址和播放 Cookie 只保存在内存中。播放器按需加载随仓库分发的 [hls.js 1.7.5](https://github.com/video-dev/hls.js/releases/tag/v1.7.5)，许可见 [hls.LICENSE](vendor/hls.LICENSE) 和 [Apache 2.0](vendor/Apache-2.0.txt)。

### 字幕联动

在同一个 OBS 场景顶层放置名为 `横屏字幕` 和 `竖屏字幕` 的浏览器源。开播、OBS 预演和直播中换源时，`ytl` 会显示当前方向的字幕，隐藏另一方向的字幕。只调整可见性，保留字幕的位置和大小。只配置一个方向也可以，缺少字幕不影响换源。

两套字幕可以使用相同的地址和尺寸。若名称不同，可在 PowerShell 指定实际名称，再用 `ytl check` 查看匹配结果。

```powershell
$env:PUREYTB_SUBTITLE_LANDSCAPE = "横版翻译"
$env:PUREYTB_SUBTITLE_PORTRAIT = "竖版翻译"
ytl check
```

### 自动下播

默认关闭。开播或直播中换源时加 `--auto-stop` 即可启用，可以关闭命令行窗口，保留 OBS 和后台控制服务。后续 `ytl <新链接>` 跨平台换源时也会沿用开关，为新场次重新确认状态。用 `ytl <链接> --no-auto-stop` 关闭，也可传当前链接。用 `ytl status` 查看监测状态。

- **TwitCasting** 每 30 秒核对一次主播及场次。同一场次连续两次明确返回 `live: false`，且 OBS 仍在推流、场景和目标源匹配时才关播。主播主页接续新场次后会重置结束确认。若场次变化且未接续，监测会取消并保留推流，请用 `ytl <链接> --auto-stop` 重新换源并监测，或用 `ytl stop` 关播。
- **YouTube** 固定查询本次选中的视频 ID。使用频道链接时，启用期间暂停频道跟随，避免自动跳到下一场。普通视频、回放不会触发下播。
- 先通过 `yt-dlp` 确认该视频正在直播（`is_live`），随后约每分钟查询一次。第一次查到 `post_live` 或 `was_live` 后，等待 32 秒再查。连续两次确认结束，且 OBS 仍在推流、场景和目标源匹配时，才会执行与 `ytl stop` 相同的流程。若使用 `--portrait` 或 `--landscape` 跳过尺寸查询，后台会单独确认直播状态。
- 播放器卡住、播放报错或失去回执都不会触发关播。登录验证、超时、视频不可访问和不明确的查询结果会中断连续确认，继续推流并等待下一次查询。若源已结束但 YouTube 一直无法提供明确状态（例如转为私密），请手动执行 `ytl stop`。遇到风控可能仍需手动刷新播放器。
- 自动下播只对本次推流有效。手动停推、OBS 连接断开、`ytl off`、`ytl shutdown` 或通过 HTTP 改目标都会撤销监测。重启服务不会恢复旧授权。监测期间请保持 B 站脚本使用同一账号和直播间。

### 本机联动配置

联动使用 Windows、Node.js 22+ 和 OBS WebSocket 5。无需安装 npm 包。YouTube 自动识别和自动下播需要 `yt-dlp`。TwitCasting 自动识别方向需要 FFmpeg 自带的 `ffprobe`，在终端运行 `ffprobe -version` 可检查 PATH。缺少它时，开播或换源可手动加 `--portrait` 或 `--landscape`。

1. 在同一个 OBS 场景下直接放置两个浏览器源，尺寸分别为 1920×1080 和 1080×1920。场景和来源可以任意命名。两者都使用 `http://127.0.0.1:8765/`，勾选「关闭源时关闭浏览器」。请将两个源放在场景顶层，避免嵌套在组或子场景中。
2. 在「工具 → WebSocket 服务器设置」启用服务器和身份验证。命令只连接本机，从 OBS 的配置读端口和密码。默认查找 `Program Files` 下的 `obs` 或 `obs-studio`。安装在其他位置时可用 `PUREYTB_OBS_EXE` 指定 `obs64.exe`。开启管理员模式时，启动可能需要确认 Windows 权限提示。
3. 在「工具 → 脚本」加载 `bilibili_live_multi.py`，确认账号已登录，有有效分区和开播平台。首次在 OBS 关闭时执行 `ytl live` 会自动备份当前场景集合，并在脚本列表末尾加入本目录的 `pureytb_obs.py`。也可以手动按此顺序加载。该脚本复用 B 站脚本的开播按钮，仅在调用期间启用自动填码和推流，不改原脚本的偏好。
4. 用 `ytl live 视频ID --preview` 检查画面，再用 `ytl check` 检查开播、切换分辨率和关播热键。若提示热键不存在，先确认登录、分区、平台，再重载 `pureytb_obs.py`。若提示旧版服务，执行一次 `ytl shutdown`。提示已触发脚本但未确认推流时，请先检查 OBS 和 B 站的实际状态，避免重复申请。

### 换电脑或使用自定义场景名

请在未推流时更新。执行一次 `ytl shutdown` 退出旧版后台服务，下一次预演或开播会自动启动新版。若 OBS 已打开，请在「工具 → 脚本」重新加载项目目录里的 `pureytb_obs.py`，或重启 OBS。运行 `ytl check` 可查看实际匹配到的场景、横屏源和竖屏源。

命令按播放器地址、端口和浏览器源属性中的宽高匹配，不依赖名称和源的可见性。若多个场景都有完整的一对源，优先使用 OBS 当前节目场景。仍无法确定时会列出候选，保留现有画面。也可以在当前 PowerShell 窗口指定场景：

```powershell
$env:PUREYTB_SCENE = "我的直播场景"
ytl check
```

执行 `Remove-Item Env:PUREYTB_SCENE` 可恢复自动选择。

### 代理和 YouTube 的 Firefox 登录态

需要代理时，在 `ytl.cmd` 同目录的 `.ytl-proxy` 文件里写一行 `http://127.0.0.1:7897`。该文件仅在本机使用。也可以在 PowerShell 中设置 `$env:PUREYTB_PROXY = "http://127.0.0.1:7897"` 覆盖文件，设为 `"system"` 恢复各工具默认行为。环境变量由进程启动时继承，改动后请在未推流时用 `ytl shutdown` 退出旧服务。

- **TwitCasting** 的直播查询、播放清单和分片都会使用上述代理。仅支持 HTTP(S) 代理，需要支持 [内置代理配置](https://nodejs.org/api/http.html#built-in-proxy-support) 的 Node.js 22.21+（22.x）或 24.5 及以上版本。TwitCasting 不使用 Firefox 登录态。
- **YouTube** 的 `yt-dlp` 查询使用上述代理，终端会显示所选代理，超时、连接重置等错误会自动重试一次。单场视频可用 `ytl live 视频ID --preview --portrait` 或 `--landscape` 跳过识别。

以上设置不改变系统、OBS 或 B 站脚本的网络设置。

如果 YouTube 要求登录验证，可先在 Firefox 登录 YouTube，再执行 `ytl live 视频ID --preview --cookies-from-browser firefox`。在 `ytl.cmd` 同目录的 `.ytl-cookies-from-browser` 中写入一行 `firefox`，即可让本机后续的尺寸识别默认使用该选项。加 `--no-cookies-from-browser` 可单次禁用，删除该配置文件可取消默认设置。

配置文件只存浏览器名称，已加入 Git 忽略列表。yt-dlp 直接读取浏览器登录态，PureYTB 不导出 Cookie，也不会把 Firefox 登录态同步到 OBS 浏览器源。

## 只使用播放器

YouTube 播放需要 Node.js 18+。TwitCasting 建议使用 Node.js 22.21+（22.x）或 24.5 及以上版本。

1. 在 OBS 里添加「浏览器」源，URL 填：

   ```
   http://127.0.0.1:8765/
   ```

2. 打开命令行（CMD 或 PowerShell），进到这个目录，然后：

   ```bat
   ytl https://www.youtube.com/live/xxxxxxxxxxx
   ```

   > 第一次执行会自动在后台把控制服务拉起来，不用单独开窗口。
   > 想让它常驻，可以直接双击 `serve.cmd`，或者用下面的「开机自启」。

搞定。之后再切台，同样一条 `ytl <链接>`。

## 命令行用法

```
ytl live <链接或ID>        启动 OBS 并在 B 站开播
ytl live <链接> --auto-stop  原直播结束后自动下播
ytl live <链接> --preview  在 OBS 预演，不开播
ytl <直播链接或视频ID>     切换 OBS 里的画面，必要时调整分辨率并重推
ytl <链接> --auto-stop     换源时启用自动下播
ytl <链接> --no-auto-stop  换源时取消自动下播
ytl stop                   停止 OBS 推流、结束 B 站直播、清空播放目标
ytl check                  查看 OBS 连接、推流状态、浏览器源和开关播热键
ytl status                 查看当前播放目标和自动下播状态
ytl off                    清空播放目标，不停推
ytl serve                  前台启动控制服务（Ctrl+C 结束）
ytl shutdown               停止后台控制服务
ytl open                   用浏览器打开预览
ytl help                   帮助
```

支持的输入格式（都能直接粘）：

| 输入 | 说明 |
| --- | --- |
| `xxxxxxxxxxx` | 11 位视频 ID |
| `https://www.youtube.com/watch?v=xxxxxxxxxxx` | 普通视频/直播链接 |
| `https://youtu.be/xxxxxxxxxxx?t=30` | 短链接（自动去掉多余参数） |
| `https://www.youtube.com/live/xxxxxxxxxxx` | 直播链接 |
| `https://www.youtube.com/@频道名/live` | **频道直播间**，自动解析当前正在播的那场 |
| `@频道名` | 同上，简写 |
| `https://www.youtube.com/channel/UCxxxx/live` | 频道ID形式 |
| `https://twitcasting.tv/c:example` | TwitCasting 主播当前的公开直播 |
| `https://twitcasting.tv/c:example/movie/123456789` | TwitCasting 指定场次，也接受 `/twplayer/场次ID` |
| `看这个 https://youtu.be/xxxxxxxxxxx 很精彩` | 文字里夹带的链接也能认出来 |

贴错格式也不用担心：`ytl` 会告诉你它到底认出了什么、标题是什么。

### YouTube 频道跟随

直接绑频道，而不是某一场直播：

```bat
ytl @SkyNews/live
```

- 当前正在播 → 立刻切过去；
- 还没开播 → 显示「等待直播开始」，**开播后 1 分钟内自动切过去**；
- 这一场结束、下一场开始 → 自动跟着换，不用再敲命令。

服务每隔 45 秒检查一次绑定频道的直播状态。

## OBS 设置要点

| 选项 | 建议 |
| --- | --- |
| URL | `http://127.0.0.1:8765/` |
| 宽度/高度 | 按你的直播比例，1920×1080 或 2560×1440 |
| 关闭源时关闭浏览器 | 建议开（不占资源） |
| 场景激活时刷新浏览器 | 建议**关**，切台已经由服务推送，刷新反而会闪一下 |
| 通过 OBS 控制音频 | 需要调音量/混音时勾上 |

**不想开控制服务也行**：这个页面本身还是原来那个纯静态页，OBS 用「本地文件」选 `index.html`，地址后面加 `?v=视频ID` 就能固定播一场。有控制服务时它会自动接管；服务没开也照样能播（只是不能远程切台）。

## 开机自启（可选）

把 `serve.cmd` 的快捷方式丢进启动文件夹：

1. `Win + R` → 输入 `shell:startup` → 回车
2. 在打开的文件夹里右键 → 新建 → 快捷方式 → 目标填：

   ```
   "D:\PureYTB\serve.cmd"
   ```

这样开机后控制服务就在后台跑着，OBS 打开即有画面。服务本身很轻（几十 MB 内存、几乎不占 CPU）。

## 常见问题

**Q：`ytl` 提示「命令找不到」**
把本目录加进 `PATH`，或者直接用 `D:\PureYTB\ytl.cmd`。也可以 `node ctrl.js ...`。

**Q：OBS 里是黑的 / 提示还没有指定目标**
说明控制服务没在跑，或没有设定目标。`ytl status` 看一下；`ytl <链接>` 再来一次。

**Q：OBS 里显示「无法访问此网站」**
服务没启动时 OBS 加载不到页面。先 `ytl status` 确认服务在跑；如果 OBS 已经停在错误页，在「来源」上右键 → 刷新（或者勾上「场景激活时刷新浏览器」让它自己恢复）。建议按上面的「开机自启」配一下，就不会遇到。

**Q：中文乱码**
用 `ytl.cmd`（它会 `chcp 65001`）；若直接 `node ctrl.js`，先执行一次 `chcp 65001`。

**Q：画面提示「视频不可用」/ 一直转圈**
这场直播关闭了「允许嵌入」（Allow embedding），任何网页播放器都放不了，只能换台。

**Q：频道解析成「未开播」，但频道明明在播**
YouTube 对部分网络会返回验证页，导致解析不到。这种情况下把那一场的「分享 → 复制链接」直接 `ytl` 过去即可（单场切换 100% 可靠）。

**Q：想换端口**
两个地方要一致：
1. `ytl --port 8800 <链接>` 和 `serve.cmd`（默认读 `PUREYTB_PORT` 环境变量）；
2. OBS 里的 URL 改成 `http://127.0.0.1:8800/`。

**Q：`server.log` 里一堆 `UNDICI-EHPA Warning`**
Node 在使用系统代理时的实验性提示，无害。

## 目录

```
index.html      播放页（OBS 浏览器源加载的就是它）
server.js       本地控制服务：状态 + SSE 推送 + HTTP 接口
ctrl.js         命令行入口（ytl 的实际实现）
ytl.cmd         命令行包装（chcp 65001）
serve.cmd       双击启动控制服务
lib/target.js   识别平台和链接类型
lib/yt.js       YouTube 链接解析 / 频道直播解析 / 标题查询
lib/twitcasting.js  TwitCasting 场次查询和网络请求
lib/tc-relay.js  预检新场次和切换播放会话
lib/tc-hls.js   中转直播清单、分片及探测视频方向
lib/settings.js  本地代理和配置读取
vendor/         本地 HLS 播放器及许可
lib/obs.js      OBS WebSocket 连接、启动和脚本注册
lib/live.js     识别尺寸、调整场景、检查播放状态和推流状态
lib/resize.js   临时停推、切换分辨率与恢复推流
lib/end-check.js  核实同一场直播是否结束
lib/auto-stop.js  监测本次推流并在确认结束后关播
lib/scene.js    按播放器地址和尺寸查找 OBS 场景与浏览器源
lib/bridge.js   将已确认的场景名传给 OBS 开播和关播脚本
lib/stop.js     停止推流并核对 B 站关播回执
pureytb_obs.py  在 OBS 内调用已加载的 B 站脚本开播和关播
test/           单元测试（node --test test/*.test.js）
state.json      运行状态（记录当前播什么，自动生成，不入库）
server.log      后台服务的日志（自动生成，不入库）
```

## HTTP 接口（方便写别的自动化）

| 接口 | 作用 |
| --- | --- |
| `GET /api/state` | 当前状态 JSON |
| `GET /api/set?v=VIDEO_ID` | 切换目标（也可以传 `url=`） |
| `POST /api/target` | 切换目标，请求体是链接/ID 纯文本，或 `{"target":"..."}` |
| `GET /api/off` | 关闭画面 |
| `GET /api/events` | SSE 事件流，`{"type":"target","state":{...}}` |
| `GET /api/resolve?q=...` | 只解析不切换，用来调试 |
| `POST /api/twitcasting/prepare` | 预检 TwitCasting 当前直播并返回尺寸，保留原播放目标 |
| `GET /api/health` | 存活检查 |
| `GET /api/playback?size=1080x1920` | 当前目标的 OBS 播放回执，3 秒过期 |

只监听 `127.0.0.1`，不会暴露到局域网。

## 开发

```bat
node --test test/*.test.js
python -B test/bridge_test.py
```
