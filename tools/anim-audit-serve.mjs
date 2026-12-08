// 本地给浏览器发 tools/ 下的调试模块(带 CORS):node tools/anim-audit-serve.mjs [端口,默认 8799]
//   然后在游戏页面控制台:const { audit } = await import('http://localhost:8799/anim-audit.js'); await audit()
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const port = +process.argv[2] || 8799;
http.createServer((req, res) => {
  const name = path.basename(new URL(req.url, 'http://x').pathname);
  const file = path.join(dir, name);
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (!name.endsWith('.js') || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`anim-audit: http://localhost:${port}/anim-audit.js`));
