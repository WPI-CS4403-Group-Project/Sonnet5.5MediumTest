'use strict';
// Usage: npm run backup   (uses DATA_DIR and BACKUP_DIR from the environment)
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { runBackup } = require('../lib/backup');

const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');
const db = new DatabaseSync(path.join(dataDir, 'fishmessaging.db'));
console.log('Backup written to', runBackup(db, { dataDir, backupDir, keep: Number(process.env.BACKUP_KEEP || 14) }));
db.close();
