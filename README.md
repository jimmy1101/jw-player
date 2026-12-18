# LibrePlayer · 本地全能源播放器

单机零外部依赖的本地播放源播放器，支持只设置一个播放源即刻加载节目并播放。兼容 **Node.js 16+**，无需安装数据库或 Docker。

## 支持的播放源类型

1. **直播源（M3U / M3U8 / TXT）**：自动解析频道分组、台标、`#EXTVLCOPT` / `#KODIPROP` 请求头、多线路备份以及 XMLTV 节目单（EPG）。
2. **点播源（苹果 CMS API）**：支持标准 `api.php/provide/vod`（JSON 与 XML），支持分类浏览、片名搜索、多线路选集、自动连播下一集与断点续播。
3. **订阅配置（TVBox 单仓 / SourceList JSON）**：自动提取兼容的直播源与苹果 CMS 点播源，跳过需原生 Spider 引擎的条目。
4. **直连视频流**：单个 `.m3u8`、`.mp4`、`.flv` 地址直接加载播放。

## 快速启动

- **本机使用**：双击 `start.bat`，或运行：
  ```bash
  node server.js
  ```
  浏览器打开 `http://127.0.0.1:8080`。

- **局域网手机/电视共用**：双击 `start-lan.bat`，或运行：
  ```bash
  set HOST=0.0.0.0 && node server.js
  ```

## 运行测试

```bash
npm test
```
