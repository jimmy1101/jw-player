module.exports = {
  apps: [
    {
      name: 'jw-player',
      script: './server.js',
      env: {
        HOST: '127.0.0.1',
        PORT: 8082,
        PUBLIC_MODE: '1',
        DEFAULT_SOURCE_URL: 'https://api.wujinapi.net/api.php/provide/vod',
        DEFAULT_SOURCE_NAME: '无尽资源(默认)',
        // 如需启用访问密码请取消下方注释并修改密码：
        // PASSWORD: 'your-password',
      },
    },
  ],
};
