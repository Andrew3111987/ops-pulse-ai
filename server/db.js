'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(__dirname, '..', 'data');

function createDatabase(dbPath = process.env.DB_PATH || path.join(DATA_DIR, 'ops-pulse.db')) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  initSchema(db);
  seedDefaultsAndDemo(db);
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT UNIQUE,
      channel TEXT NOT NULL CHECK(channel IN ('zalo', 'gmail', 'erp')),
      sender TEXT NOT NULL,
      group_or_thread TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT 'Chung',
      subject TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      raw_json TEXT DEFAULT '{}',
      analyzed INTEGER NOT NULL DEFAULT 0,
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal', 'attention', 'urgent', 'critical')),
      ai_summary TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_analyzed ON messages(analyzed);

    CREATE TABLE IF NOT EXISTS erp_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      project_name TEXT NOT NULL DEFAULT 'Chung',
      department TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '',
      planned_end_date TEXT NOT NULL DEFAULT '',
      actual_end_date TEXT DEFAULT '',
      progress_pct REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'on_track' CHECK(status IN ('on_track', 'at_risk', 'delayed', 'completed')),
      delay_days INTEGER NOT NULL DEFAULT 0,
      budget_impact TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      source TEXT NOT NULL DEFAULT 'import',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_erp_status ON erp_items(status, delay_days DESC);

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT UNIQUE,
      title TEXT NOT NULL,
      project_name TEXT NOT NULL DEFAULT 'Chung',
      category TEXT NOT NULL DEFAULT 'Tiến độ',
      categories_json TEXT NOT NULL DEFAULT '[]',
      severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('critical', 'high', 'medium', 'low')),
      delay_days INTEGER NOT NULL DEFAULT 0,
      deadline TEXT DEFAULT '',
      owner TEXT DEFAULT '',
      source_channels TEXT NOT NULL DEFAULT '[]',
      source_refs TEXT NOT NULL DEFAULT '[]',
      channel_evidence_json TEXT NOT NULL DEFAULT '{}',
      root_cause TEXT DEFAULT '',
      impact TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'in_progress', 'resolved', 'dismissed')),
      ai_engine TEXT NOT NULL DEFAULT 'heuristic',
      detected_at TEXT NOT NULL,
      resolved_at TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_alerts_status_sev ON alerts(status, severity, detected_at DESC);

    CREATE TABLE IF NOT EXISTS action_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      strategy_type TEXT NOT NULL DEFAULT 'Khắc phục tức thời',
      steps_json TEXT NOT NULL DEFAULT '[]',
      assignee TEXT DEFAULT '',
      target_date TEXT DEFAULT '',
      expected_impact TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'P1' CHECK(priority IN ('P1', 'P2', 'P3')),
      status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'approved', 'executing', 'completed', 'rejected')),
      ai_generated INTEGER NOT NULL DEFAULT 1,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_plans_alert ON action_plans(alert_id);

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_type TEXT NOT NULL CHECK(report_type IN ('daily', 'weekly')),
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      title TEXT NOT NULL,
      executive_summary TEXT NOT NULL DEFAULT '',
      highlights_json TEXT NOT NULL DEFAULT '[]',
      delays_summary_json TEXT NOT NULL DEFAULT '[]',
      recommendations_json TEXT NOT NULL DEFAULT '[]',
      metrics_json TEXT NOT NULL DEFAULT '{}',
      markdown_content TEXT NOT NULL DEFAULT '',
      generated_by TEXT NOT NULL DEFAULT 'heuristic',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_reports_type_period ON reports(report_type, period_start DESC);

    CREATE TABLE IF NOT EXISTS sync_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      items_ingested INTEGER NOT NULL DEFAULT 0,
      alerts_created INTEGER NOT NULL DEFAULT 0,
      message TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      actions_json TEXT NOT NULL DEFAULT '[]',
      engine TEXT NOT NULL DEFAULT 'heuristic',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Safe migrations for existing databases
  const alertCols = db.prepare('PRAGMA table_info(alerts)').all().map((c) => c.name);
  if (!alertCols.includes('categories_json')) {
    db.exec("ALTER TABLE alerts ADD COLUMN categories_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!alertCols.includes('channel_evidence_json')) {
    db.exec("ALTER TABLE alerts ADD COLUMN channel_evidence_json TEXT NOT NULL DEFAULT '{}';");
  }
}

function isoOffset(daysOffset, hour = 9, minute = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  d.setHours(hour, minute, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

function dateOffset(daysOffset) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function getSetting(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (row && row.value !== '') return row.value;
  return fallback;
}

function setSetting(db, key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, value == null ? '' : String(value));
}

function getAllSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

function seedDefaultSettings(db) {
  const defaults = {
    gemini_api_key: process.env.GEMINI_API_KEY || '',
    gemini_model: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
    gmail_client_id: process.env.GMAIL_CLIENT_ID || '',
    gmail_client_secret: process.env.GMAIL_CLIENT_SECRET || '',
    gmail_redirect_uri:
      process.env.GMAIL_REDIRECT_URI ||
      `${process.env.APP_BASE_URL || 'http://127.0.0.1:3080'}/api/integrations/gmail/callback`,
    gmail_query: 'newer_than:7d',
    gmail_refresh_token: '',
    gmail_access_token: '',
    gmail_token_expiry: '',
    gmail_connected_email: '',
    zalo_app_id: process.env.ZALO_APP_ID || '',
    zalo_oa_secret: process.env.ZALO_OA_SECRET || '',
    zalo_access_token: process.env.ZALO_ACCESS_TOKEN || '',
    zalo_webhook_secret: process.env.ZALO_WEBHOOK_SECRET || '',
    erp_base_url: process.env.ERP_BASE_URL || '',
    erp_api_key: process.env.ERP_API_KEY || '',
    erp_auth_header: process.env.ERP_AUTH_HEADER || 'Authorization',
    erp_tasks_endpoint: process.env.ERP_TASKS_ENDPOINT || '/api/tasks',
    erp_webhook_secret: process.env.ERP_WEBHOOK_SECRET || '',
    auto_sync_enabled: 'false',
    auto_sync_interval_minutes: '15',
  };

  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  for (const [k, v] of Object.entries(defaults)) {
    stmt.run(k, v);
  }
}

function seedDemoData(_db) {
  // Đã tắt dữ liệu mẫu giả lập — hệ thống chỉ lưu trữ dữ liệu dự án thực tế của người dùng.
}

function seedDefaultsAndDemo(db) {
  seedDefaultSettings(db);
}

function resetDemoData(db) {
  clearOperationalData(db);
}

function clearOperationalData(db) {
  db.exec(`
    DELETE FROM action_plans;
    DELETE FROM alerts;
    DELETE FROM messages;
    DELETE FROM erp_items;
    DELETE FROM reports;
    DELETE FROM sync_logs;
  `);
  setSetting(db, '__demo_seeded', 'cleared');
}

module.exports = {
  createDatabase,
  getSetting,
  setSetting,
  getAllSettings,
  resetDemoData,
  clearOperationalData,
  isoOffset,
  dateOffset,
};
