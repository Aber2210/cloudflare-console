// scripts/smoke/webhook-receiver.mjs — Webhook 接收端（告警测试用；由 smoke.mjs 拆出）
import http from 'node:http';

// ---------------- Webhook 接收端（告警测试用） ----------------
const WEBHOOK_PORT = 18903;
const hookSeen = [];
const hookServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try { json = JSON.parse(body); } catch { json = null; }
    hookSeen.push({ headers: req.headers, body, json });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
});

export { hookServer, hookSeen, WEBHOOK_PORT };
