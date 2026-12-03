# PureYTB —— OBS 里用命令行切台的 YouTube 直播播放器

一个给 OBS「浏览器源」用的极简 YouTube 播放页，加上一个本地控制服务，让你**在命令行一条命令就换掉正在播的直播**，OBS 那边不用点、不用刷新、不用改地址。

```
ytl https://www.youtube.com/live/xxxxxxxxxxx     ← 命令行切台
        │
        ▼
本地控制服务 127.0.0.1:8765（Node，零依赖）
        │  SSE 推送
        ▼
OBS 浏览器源 http://127.0.0.1:8765/   ← 地址永远不变，画面当场换掉
```

## 快速开始

需要 Node.js 18+（用到内置 `fetch`）。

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
ytl <直播链接或视频ID>     切换 OBS 里的画面
ytl status                 查看当前播的是什么
ytl off                    关闭画面（黑屏）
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
| `看这个 https://youtu.be/xxxxxxxxxxx 很精彩` | 文字里夹带的链接也能认出来 |

贴错格式也不用担心：`ytl` 会告诉你它到底认出了什么、标题是什么。

### 频道跟随（推荐给固定频道）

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
lib/yt.js       链接解析 / 频道直播解析 / 标题查询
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
| `GET /api/health` | 存活检查 |

只监听 `127.0.0.1`，不会暴露到局域网。

## 开发

```bat
node --test test/*.test.js
```
