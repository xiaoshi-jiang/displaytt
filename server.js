const express = require('express');
const ping = require('ping');
const path = require('path');
const http = require('http');
const fs = require('fs');

const app = express();
const PORT = 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

// ==================== 后台监测引擎 ====================
// 内存中保存所有监测目标，格式:
// monitors = { "192.168.1.1": { ip, label, alive, time, lastCheck, logs[], timer, interval } }
const monitors = {};

const MAX_LOGS = 80; // 每个 IP 最多保留日志条数
const ONLINE_WINDOW = 5 * 60 * 1000; // 5 分钟窗口（毫秒）

// ==================== 持久化 ====================
function saveData() {
  try {
    const data = Object.values(monitors).map(m => ({
      ip: m.ip,
      label: m.label
    }));
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error('[SAVE] 保存失败:', err.message);
  }
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;

    console.log(`[LOAD] 从 data.json 恢复 ${list.length} 个监测目标`);
    for (const item of list) {
      if (!item.ip || monitors[item.ip]) continue;

      const mon = {
        ip: item.ip,
        label: item.label || item.ip,
        alive: null,
        time: null,
        lastCheck: null,
        lastSeenAlive: null,
        lastPingAlive: false,
        logs: [],
        timer: null,
        retryTimer: null,
        interval: 1,
        lastVisit: null,
        visitFailed: false,
        targetUrl: getTargetUrl(item.ip)
      };

      monitors[item.ip] = mon;
      addMonitorLog(mon, `服务器启动，恢复监测 ${item.ip}`, 'info');
      startMonitorLoop(mon);
      console.log(`  [+] 恢复: ${item.ip} (${mon.label})`);
    }
  } catch (err) {
    console.error('[LOAD] 加载 data.json 失败:', err.message);
  }
}

function getTargetUrl(ip) {
  return `http://${ip}:6095/controller?action=startapp&&type=packagename&packagename=de.ozerov.fully`;
}

function addMonitorLog(mon, message, type) {
  const entry = {
    time: new Date().toLocaleTimeString('zh-CN'),
    message,
    type // 'online' | 'offline' | 'info'
  };
  mon.logs.unshift(entry);
  if (mon.logs.length > MAX_LOGS) mon.logs.length = MAX_LOGS;
}

async function doPing(ip) {
  try {
    const isWin = process.platform === 'win32';
    const result = await ping.promise.probe(ip, {
      timeout: 2,
      extra: isWin ? ['-n', '1', '-w', '2000'] : ['-c', '1', '-W', '2']
    });
    return { alive: result.alive, time: result.avg || result.time || null };
  } catch {
    return { alive: false, time: null };
  }
}

function startMonitorLoop(mon) {
  // 防止重复
  if (mon.timer) clearInterval(mon.timer);

  // 初始状态设为离线（未知视为离线）
  if (mon.alive === null) mon.alive = false;

  const check = async () => {
    const result = await doPing(mon.ip);
    const now = Date.now();
    mon.lastCheck = new Date().toISOString();
    mon.lastPingAlive = result.alive;

    const wasAlive = mon.alive;

    if (result.alive) {
      // 当前 ping 成功 → 立即判定为在线
      mon.lastSeenAlive = now;
      mon.time = result.time;
      mon.alive = true;

      if (!wasAlive) {
        // 离线 → 在线：记日志 + 后台访问目标页面
        mon.visitFailed = false; // 重置访问失败标记
        addMonitorLog(mon, `✅ ${mon.ip} 在线 — 延迟 ${result.time || '--'}ms`, 'online');
        addMonitorLog(mon, `🚀 ${mon.ip} 刚刚上线！正在后台访问目标页面...`, 'info');
        visitTargetUrl(mon);
      }
    } else {
      // 当前 ping 失败 → 检查是否已超过 5 分钟无响应
      if (wasAlive) {
        // 当前是在线状态，检查上次成功距今是否超过 5 分钟
        if (mon.lastSeenAlive && (now - mon.lastSeenAlive >= ONLINE_WINDOW)) {
          // 连续 5 分钟无成功 ping → 判定为离线
          mon.alive = false;
          addMonitorLog(mon, `❌ ${mon.ip} 离线（连续 5 分钟无响应）`, 'offline');
        }
        // 未满 5 分钟：保持在线，不记日志
      }
      // 已经是离线状态：保持离线，不重复记日志
    }
  };

  // 立即执行一次
  check();
  // 每 1 秒检测一次
  mon.timer = setInterval(check, 1000);
}

function stopMonitorLoop(mon) {
  if (mon.timer) { clearInterval(mon.timer); mon.timer = null; }
  if (mon.retryTimer) { clearTimeout(mon.retryTimer); mon.retryTimer = null; }
}

// 后台 HTTP GET 访问目标页面（失败自动重试，最多 20 次，间隔 5 秒）
const MAX_VISIT_RETRIES = 20;
const VISIT_RETRY_DELAY = 5000; // 5 秒

function visitTargetUrl(mon, attempt) {
  attempt = attempt || 1;
  // 检查 monitor 是否已被删除
  if (!monitors[mon.ip]) return;
  const url = mon.targetUrl;
  console.log(`[VISIT] 后台访问 (第${attempt}次): ${url}`);

  const req = http.get(url, { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('end', () => {
      const status = res.statusCode;
      const success = status >= 200 && status < 400;
      mon.lastVisit = { time: new Date().toISOString(), status, success };
      if (success) {
        mon.visitFailed = false;
        addMonitorLog(mon, `🌐 后台访问成功 (HTTP ${status})${attempt > 1 ? '（第' + attempt + '次尝试）' : ''}`, 'info');
        console.log(`[VISIT] ${mon.ip} 访问成功 HTTP ${status}`);
      } else {
        addMonitorLog(mon, `⚠️ 后台访问返回 HTTP ${status}（第${attempt}/${MAX_VISIT_RETRIES}次）`, 'offline');
        console.log(`[VISIT] ${mon.ip} 访问返回 HTTP ${status}`);
        retryVisit(mon, attempt);
      }
    });
  });

  req.on('error', (err) => {
    mon.lastVisit = { time: new Date().toISOString(), status: 0, success: false, error: err.message };
    addMonitorLog(mon, `⚠️ 后台访问失败: ${err.message}（第${attempt}/${MAX_VISIT_RETRIES}次）`, 'offline');
    console.log(`[VISIT] ${mon.ip} 访问出错: ${err.message}`);
    retryVisit(mon, attempt);
  });

  req.on('timeout', () => {
    req.destroy();
    mon.lastVisit = { time: new Date().toISOString(), status: 0, success: false, error: '超时' };
    addMonitorLog(mon, `⚠️ 后台访问超时（第${attempt}/${MAX_VISIT_RETRIES}次）`, 'offline');
    retryVisit(mon, attempt);
  });
}

function retryVisit(mon, attempt) {
  if (attempt >= MAX_VISIT_RETRIES) {
    mon.visitFailed = true;
    addMonitorLog(mon, `❌ 后台访问已重试 ${MAX_VISIT_RETRIES} 次仍失败，请手动处理`, 'offline');
    console.log(`[VISIT] ${mon.ip} 重试 ${MAX_VISIT_RETRIES} 次后放弃`);
    return;
  }
  // 如果 IP 已变为离线则不再重试
  if (!mon.alive) {
    addMonitorLog(mon, `⏹️ IP 已离线，停止重试访问`, 'info');
    return;
  }
  const next = attempt + 1;
  addMonitorLog(mon, `🔄 ${VISIT_RETRY_DELAY / 1000}秒后第${next}次重试...`, 'info');
  mon.retryTimer = setTimeout(() => {
    mon.retryTimer = null;
    // 重试前检查是否还存在且在线
    if (!monitors[mon.ip]) return;
    if (mon.alive) {
      visitTargetUrl(mon, next);
    } else {
      addMonitorLog(mon, `⏹️ IP 已离线，取消第${next}次重试`, 'info');
    }
  }, VISIT_RETRY_DELAY);
}

// ==================== 中间件 ====================
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ==================== 登录验证 ====================
const AUTH_USER = 'admin';
const AUTH_PASS = '888888';
// 简单 token 存储
const validTokens = new Set();

function generateToken() {
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}

// 登录接口（不需要验证）
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (username === AUTH_USER && password === AUTH_PASS) {
    const token = generateToken();
    validTokens.add(token);
    console.log(`[AUTH] 登录成功`);
    res.json({ success: true, token });
  } else {
    res.json({ success: false, message: '账号或密码错误' });
  }
});

// API 鉴权中间件（保护 /api/monitors 等接口）
function authMiddleware(req, res, next) {
  const token = req.headers['x-auth-token'];
  if (token && validTokens.has(token)) {
    return next();
  }
  res.status(401).json({ success: false, message: '未登录' });
}

// 对所有 /api/monitors 接口加鉴权
app.use('/api/monitors', authMiddleware);

// ==================== API ====================

// 添加监测 IP
app.post('/api/monitors', (req, res) => {
  const { ip, label, interval } = req.body;
  if (!ip) return res.json({ success: false, message: '请输入 IP 地址' });

  const ipRegex = /^(\d{1,3}\.){3}\d{1,3}$/;
  const domainRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;
  if (!ipRegex.test(ip) && !domainRegex.test(ip)) {
    return res.json({ success: false, message: 'IP 格式不正确' });
  }

  if (monitors[ip]) {
    return res.json({ success: false, message: `${ip} 已在监测列表中` });
  }

  const mon = {
    ip,
    label: label || ip,
    alive: null,        // null=尚未检测
    time: null,
    lastCheck: null,
    lastSeenAlive: null, // 最后一次 ping 通的时间戳
    lastPingAlive: false, // 最近一次 ping 的原始结果
    logs: [],
    timer: null,
    retryTimer: null,
    interval: 1,         // 固定 1 秒
    lastVisit: null,       // { time, status, success, error? }
    visitFailed: false,     // 20次重试仍失败时为 true
    targetUrl: getTargetUrl(ip)
  };

  monitors[ip] = mon;
  addMonitorLog(mon, `开始后台监测 ${ip} (每秒检测，5分钟窗口判定在线)`, 'info');
  startMonitorLoop(mon);
  saveData(); // 持久化

  console.log(`[+] 添加监测: ${ip} (${mon.label}), 1s/次, 5min窗口`);
  res.json({ success: true });
});

// 移除监测 IP
app.delete('/api/monitors/:ip', (req, res) => {
  const { ip } = req.params;
  const mon = monitors[ip];
  if (!mon) return res.json({ success: false, message: '该 IP 不在监测列表中' });

  stopMonitorLoop(mon);
  delete monitors[ip];
  saveData(); // 持久化
  console.log(`[-] 移除监测: ${ip}`);
  res.json({ success: true });
});

// 获取所有监测状态 (前端轮询此接口刷新界面)
app.get('/api/monitors', (req, res) => {
  const list = Object.values(monitors).map(m => ({
    ip: m.ip,
    label: m.label,
    alive: m.alive,
    time: m.time,
    lastCheck: m.lastCheck,
    interval: m.interval,
    targetUrl: m.targetUrl,
    lastVisit: m.lastVisit,
    visitFailed: m.visitFailed || false,
    logs: m.logs.slice(0, 30) // 只返回最近 30 条
  }));
  res.json({ success: true, monitors: list });
});

// 获取某个 IP 的完整日志
app.get('/api/monitors/:ip/logs', (req, res) => {
  const mon = monitors[req.params.ip];
  if (!mon) return res.json({ success: false, logs: [] });
  res.json({ success: true, logs: mon.logs });
});

// 手动触发后台访问目标页面
app.post('/api/monitors/:ip/visit', (req, res) => {
  const mon = monitors[req.params.ip];
  if (!mon) return res.json({ success: false, message: 'IP 不在监测列表' });
  if (!mon.alive) return res.json({ success: false, message: '设备离线，无法访问' });
  mon.visitFailed = false;
  visitTargetUrl(mon);
  res.json({ success: true, message: '已发起后台访问' });
});

// 手动标记访问成功（人工确认）
app.post('/api/monitors/:ip/mark-success', (req, res) => {
  const mon = monitors[req.params.ip];
  if (!mon) return res.json({ success: false, message: 'IP 不在监测列表' });
  mon.visitFailed = false;
  mon.lastVisit = { time: new Date().toISOString(), status: 200, success: true };
  addMonitorLog(mon, `✅ 人工标记访问成功`, 'online');
  console.log(`[MANUAL] ${mon.ip} 人工标记访问成功`);
  res.json({ success: true, message: '已标记为访问成功' });
});

// ==================== 启动 ====================
app.listen(PORT, () => {
  console.log(`服务器已启动: http://localhost:${PORT}`);
  console.log('所有 IP 监测在服务器后台运行，关闭浏览器不影响检测。');
  // 启动时加载持久化数据
  loadData();
});
