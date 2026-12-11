# 两个陌生人 / Two Strangers

随机一对一文字聊天（中英双语）。

## 部署
1. 安装 Node.js（LTS 版），注册 Cloudflare 账号
2. 在本文件夹运行：
   npm install
   npx wrangler login
   npm run deploy
3. 打开终端里显示的 *.workers.dev 网址，用两个窗口测试

本地预览：npm run dev

## 公开推广前
- 在页面加上 Impressum（运营者信息）和完整的隐私政策
- “18+”只是自我声明，不是年龄验证
- 举报和限速只是基础防护，没有内容审核
- 所有人共用一个 Durable Object，适合小规模；用户很多时需要分区
- 费用与免费额度以 Cloudflare 官网为准
