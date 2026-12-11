import { DurableObject } from "cloudflare:workers";

const MAX_LEN = 500;          // 单条消息最大字数
const RATE = [5, 5000];       // 每 5 秒最多 5 条
const REPORT_LIMIT = 3;       // 被 3 个不同网络举报后封禁
const DAY = 86400000;
const MAX_PER_IP = 5;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== "/ws") return new Response("Not found", { status: 404 });
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected websocket", { status: 426 });
    const origin = req.headers.get("Origin");
    if (origin && new URL(origin).host !== url.host) return new Response("Forbidden", { status: 403 });
    return env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(req);
  },
};

// 单一大厅：负责配对和转发。聊天内容从不写入存储。
export class Lobby extends DurableObject {
  async fetch(req) {
    const ip = await this.hash(req.headers.get("CF-Connecting-IP") || "local");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: crypto.randomUUID(), ip, cid: "", partner: null, waiting: false, blocked: [], sent: [] });
    const banned = ((await this.ctx.storage.get("ban:" + ip)) || 0) > Date.now();
    const crowded = this.ctx.getWebSockets().filter(w => w.deserializeAttachment()?.ip === ip).length > MAX_PER_IP;
    if (banned || crowded) {
      this.send(server, { type: banned ? "banned" : "crowded" });
      server.close(1008, "rejected");
    } else this.broadcastCount();
    return new Response(null, { status: 101, webSocket: client });
  }

  async hash(text) {
    let salt = await this.ctx.storage.get("salt");
    if (!salt) await this.ctx.storage.put("salt", (salt = crypto.randomUUID()));
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + text));
    return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  send(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }

  find(id) { return this.ctx.getWebSockets().find(w => w.deserializeAttachment()?.id === id); }

  broadcastCount(leaving) {
    const all = this.ctx.getWebSockets().filter(w => w !== leaving && w.readyState === 1);
    for (const w of all) this.send(w, { type: "online", n: all.length });
  }

  unpair(ws) {
    const me = ws.deserializeAttachment();
    const other = me.partner && this.find(me.partner);
    if (other) {
      other.serializeAttachment({ ...other.deserializeAttachment(), partner: null });
      this.send(other, { type: "left" });
    }
    ws.serializeAttachment({ ...me, partner: null, waiting: false });
  }

  match(ws) {
    this.unpair(ws);
    const me = ws.deserializeAttachment();
    const other = this.ctx.getWebSockets()
      .map(w => [w, w.deserializeAttachment()])
      .filter(([w, a]) => w !== ws && w.readyState === 1 && a.waiting &&
        !me.blocked.includes(a.cid) && !a.blocked.includes(me.cid))
      .sort((a, b) => a[1].waiting - b[1].waiting)[0];
    if (!other) {
      ws.serializeAttachment({ ...me, waiting: Date.now() });
      return this.send(ws, { type: "waiting" });
    }
    const [peer, them] = other;
    ws.serializeAttachment({ ...me, partner: them.id, waiting: false });
    peer.serializeAttachment({ ...them, partner: me.id, waiting: false });
    this.send(ws, { type: "matched" });
    this.send(peer, { type: "matched" });
  }

  async report(ws) {
    const me = ws.deserializeAttachment();
    const other = me.partner && this.find(me.partner);
    if (!other) return;
    const them = other.deserializeAttachment();
    ws.serializeAttachment({ ...me, blocked: [...me.blocked, them.cid].slice(-20) });
    const key = "rep:" + them.ip;
    const list = ((await this.ctx.storage.get(key)) || []).filter(r => r.at > Date.now() - DAY && r.by !== me.ip);
    list.push({ by: me.ip, at: Date.now() });
    await this.ctx.storage.put(key, list);
    this.unpair(ws);
    this.send(ws, { type: "reported" });
    if (list.length >= REPORT_LIMIT) {
      await this.ctx.storage.put("ban:" + them.ip, Date.now() + DAY);
      this.send(other, { type: "banned" });
      other.close(1008, "banned");
    }
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  // 清理过期的举报和封禁记录
  async alarm() {
    const now = Date.now();
    for (const [k, v] of await this.ctx.storage.list({ prefix: "ban:" }))
      if (v <= now) await this.ctx.storage.delete(k);
    for (const [k, v] of await this.ctx.storage.list({ prefix: "rep:" }))
      if (v.every(r => r.at <= now - DAY)) await this.ctx.storage.delete(k);
    const left = await this.ctx.storage.list({ prefix: "rep:", limit: 1 });
    if (left.size) await this.ctx.storage.setAlarm(now + DAY);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 4000) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg) return;
    const me = ws.deserializeAttachment();
    if (msg.type === "find") {
      if (!me.cid) ws.serializeAttachment({ ...me, cid: String(msg.cid || me.id).slice(0, 40) });
      this.match(ws);
    } else if (msg.type === "stop") this.unpair(ws);
    else if (msg.type === "report") await this.report(ws);
    else if (msg.type === "msg" || msg.type === "typing") {
      const other = me.partner && this.find(me.partner);
      if (!other) return;
      if (msg.type === "typing") return this.send(other, { type: "typing" });
      const text = String(msg.text || "").trim().slice(0, MAX_LEN);
      if (!text) return;
      const now = Date.now();
      const sent = me.sent.filter(t => t > now - RATE[1]);
      if (sent.length >= RATE[0]) return this.send(ws, { type: "slow", text });
      ws.serializeAttachment({ ...me, sent: [...sent, now] });
      this.send(other, { type: "msg", text });
      this.send(ws, { type: "sent", text });
    }
  }

  webSocketClose(ws) { this.drop(ws); }
  webSocketError(ws) { this.drop(ws); }
  drop(ws) {
    this.unpair(ws);
    try { ws.close(1000); } catch {}
    this.broadcastCount(ws);
  }
}
