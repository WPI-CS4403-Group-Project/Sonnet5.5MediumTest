'use strict';
const fs = require('fs');
const path = require('path');

// Consistent online backup: a snapshot of the database (VACUUM INTO) plus a copy of uploaded avatars.
// Keeps the newest `keep` backups.
function runBackup(db, { dataDir, backupDir, keep = 14 }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupDir, stamp);
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'fishmessaging.db');
  db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
  const avatars = path.join(dataDir, 'avatars');
  if (fs.existsSync(avatars)) fs.cpSync(avatars, path.join(dir, 'avatars'), { recursive: true });
  const all = fs.readdirSync(backupDir).filter((n) => /^\d{4}-\d{2}-\d{2}T/.test(n)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) {
    fs.rmSync(path.join(backupDir, old), { recursive: true, force: true });
  }
  return dir;
}

module.exports = { runBackup };
