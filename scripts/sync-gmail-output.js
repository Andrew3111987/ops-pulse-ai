'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDatabase } = require('../server/db');
const { ingestGmailBatch } = require('../server/services/gmail-connector');
const { analyzePendingData } = require('../server/services/ai-engine');
const { generateReport } = require('../server/services/report-service');

function parseGmailReadOutput(rawText) {
  const blocks = rawText.split(/\r?\n--- Message \d+ ---\r?\n/).slice(1);
  const emails = [];
  const seenKey = new Set();

  for (const block of blocks) {
    const [hdr, ...rest] = block.split(/\r?\n---\r?\n/);
    if (!hdr) continue;
    const from = (hdr.match(/^From:\s*(.+)$/m) || [])[1]?.trim() || '';
    const subject = (hdr.match(/^Subject:\s*(.+)$/m) || [])[1]?.trim() || '';
    const date = (hdr.match(/^Date:\s*(.+)$/m) || [])[1]?.trim() || '';
    const body = rest.join('\n---\n').replace(/\r/g, '').trim();

    // Filter out non-work marketing / onboarding noise
    if (/hello@render\.com|noreply@|no-reply@|google\.com/i.test(from)) continue;

    // Deduplicate identical subject + sender + date minute (e.g., double CC delivery)
    const dedupKey = `${from}|${subject}|${date.slice(0, 22)}`;
    if (seenKey.has(dedupKey)) continue;
    seenKey.add(dedupKey);

    emails.push({ from, subject, date, body });
  }
  return emails;
}

async function main() {
  const inputFile = process.argv[2];
  const account = process.argv[3] || 'andrew3111987@gmail.com';
  if (!inputFile || !fs.existsSync(inputFile)) {
    console.error('Usage: node scripts/sync-gmail-output.js <gmail-read-output.txt> [email]');
    process.exit(1);
  }

  const raw = fs.readFileSync(inputFile, 'utf8');
  const emails = parseGmailReadOutput(raw);
  const db = createDatabase(path.resolve(__dirname, '..', 'data', 'ops-pulse.db'));

  const ingested = ingestGmailBatch(db, emails, {
    connectedEmail: account,
    replaceDemo: true,
    mode: 'plugin_bridge',
  });
  const analysis = await analyzePendingData(db);
  const dailyReport = await generateReport(db, { reportType: 'daily' });
  const weeklyReport = await generateReport(db, { reportType: 'weekly' });

  const gmailAlerts = db
    .prepare("SELECT id, title, project_name, category, severity, delay_days, status FROM alerts WHERE source_channels LIKE '%gmail%' ORDER BY CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, delay_days DESC")
    .all();

  console.log(
    JSON.stringify(
      {
        account,
        parsed_work_emails: emails.length,
        ingested,
        analysis,
        gmail_alerts_total: gmailAlerts.length,
        gmail_alerts: gmailAlerts,
        reports: {
          daily_id: dailyReport.id,
          weekly_id: weeklyReport.id,
        },
      },
      null,
      2
    )
  );
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
