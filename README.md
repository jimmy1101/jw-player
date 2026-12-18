# jw-player

> 仓库地址：[jimmy1101/jw-player](https://github.com/jimmy1101/jw-player)

轻量级、零外部运行时依赖的在线 / 本地全能源播放器：只需设置一个播放源（或直接使用默认源），即可自动解析并播放直播频道与点播影视内容。兼容 **Node.js 16+**，无需配置数据库。

---

## 核心特性

1. **多源自动识别与加载**
   * **直播源（M3U / M3U8 / TXT）**：自动解析频道分组（`group-title` / `#genre#`）、台标、`#EXTVLCOPT` / `#KODIPROP` 请求头、多线路合并以及 XMLTV 节目单（EPG）。
   * **点播源（苹果 CMS API）**：兼容标准 `api.php/provide/vod`（JSON / XML），支持分类浏览、片名搜索、多线路选集、自动连播下一集与断点续播。
   * **订阅配置（TVBox 单仓 / SourceList JSON）**：支持容错 JSON（自动清理注释与尾随逗号），一键导入其中的直播与点播接口。
   * **直连流**：直接播放单个 `.m3u8`、`.mp4`、`.flv` 视频地址。
2. **多源聚合搜索与画质自动优选**
   * 支持并发检索所有已保存点播源并合并同名结果；
   * 播放详情页自动探测各来源 `.m3u8` 分辨率，按 `4K → 2K → 1080P → 720P → 普通可用` 自动排序并优选最高画质起播；
   * 播放器内置画质切换（支持多码率 HLS 自适应流与单码率分辨率识别）及倍速调节（`0.75x ~ 3.0x`）。
3. **内置 CORS 与 M3U8 切片重写代理**
   * 前端基于本地内置的 `hls.js` + `mpegts.js`，支持直连失败自动切换 `/api/proxy` 本地代理；
   * 服务端代理支持重定向跟随、`.m3u8` 相对切片与密钥 URI 重写、`Range` 拖拽转发，以及可选 `HTTP_PROXY` / `HTTPS_PROXY` 出网代理。
4. **开箱即用与线上安全模式**
   * 首次启动未配置本地状态时，默认初始化点播源 `https://api.wujinapi.net/api.php/provide/vod`（可通过环境变量 `DEFAULT_SOURCE_URL` / `DEFAULT_SOURCE_NAME` 覆盖）；
   * 支持 `PUBLIC_MODE=1`（开启内网/保留地址 SSRF 防护）与可选 `PASSWORD` 访问认证。

---

## 本地运行

* **本机启动**：双击 `start.bat`，或运行：
  ```bash
  node server.js
  ```
  浏览器打开 `http://127.0.0.1:8080`。

* **局域网共享（手机 / 平板 / 电视）**：双击 `start-lan.bat`，或设置 `HOST=0.0.0.0` 启动：
  ```bash
  HOST=0.0.0.0 PORT=8080 node server.js
  ```

---

## 线上部署

### 方式一：本地一键打包上传部署（推荐）

直接运行项目自带的一键部署脚本（双击 [deploy.bat](deploy.bat) 或执行 `npm run deploy`），会自动完成：测试校验 → 打包源码 → `scp` 上传到服务器 `/tmp/` → 远程解压并重启 PM2 与 Nginx：

1. 先复制 [deploy/deploy.local.example.json](deploy/deploy.local.example.json) 为 `deploy/deploy.local.json` 并填入您的服务器 IP、用户名与域名（该文件已在 `.gitignore` 中忽略，不会推送到 GitHub）。
2. 运行：

```bash
npm run deploy
```

也可直接通过环境变量覆盖：`DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_PORT`、`DEPLOY_DOMAIN`、`DEPLOY_AUTH=auto|password`。

### 方式二：服务器手工 PM2 + Nginx

```bash
git clone https://github.com/jimmy1101/jw-player.git
cd jw-player
pm2 start deploy/ecosystem.config.js
pm2 save
```

Nginx 反向代理参考 [deploy/nginx-tv.conf](deploy/nginx-tv.conf)（已关闭流式代理缓冲 `proxy_buffering off;`）。

### 方式三：Docker Compose

```bash
git clone https://github.com/jimmy1101/jw-player.git
cd jw-player
docker compose up -d --build
```

### 常用环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址（公网/容器环境设为 `0.0.0.0`） |
| `PORT` | `8080` | 服务端口 |
| `PUBLIC_MODE` | 未开启 | 设为 `1` 时启用代理 SSRF 防护，禁止访问内网/保留地址 |
| `PASSWORD` | 无 | 可选：设置后开启 HTTP Basic Auth 访问密码保护 |
| `DEFAULT_SOURCE_URL` | `https://api.wujinapi.net/api.php/provide/vod` | 首次启动默认激活的播放源地址 |
| `DEFAULT_SOURCE_NAME` | `无尽资源(默认)` | 默认播放源显示名称 |
| `HTTP_PROXY` / `HTTPS_PROXY` | 无 | 可选服务端出网代理地址 |

---

## 测试

```bash
npm test
```

---

## 致谢与播放源声明

* **播放源鸣谢**：本项目默认内置的播放源及测试所使用的全量源列表引用自开源项目 **[rss1126/libretv-sources](https://github.com/rss1126/libretv-sources)**，特此感谢原作者的整理与分享。
* **播放器内核与生态致谢**：播放内核基于开源项目 [hls.js](https://github.com/video-dev/hls.js) 与 [mpegts.js](https://github.com/xqq/mpegts.js)，源格式与架构设计参考自开源社区（如 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV)）。
* **免责声明**：`jw-player` 仅提供播放源解析、聚合检索与播放代理工具能力，**本项目不存储、不制作、不分发任何视频或直播内容**。所有视频与频道数据的版权、可用性与合法性均由对应第三方数据源负责。
