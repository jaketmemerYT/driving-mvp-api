const assert = require('assert');
process.env.DB_FILE = ':memory:';
process.env.SKIP_LEGACY_IMPORT = 'true';

const db = require('../db');

(async () => {
  console.log('Running backend DB tests...');

  const admin = db.createUser({
    name: 'Admin Tester',
    email: 'admin@test.local',
    passwordHash: 'hash',
    preferences: {},
    role: 'admin',
  });
  assert.strictEqual(admin.role, 'admin', 'Admin role should be preserved');
  assert.strictEqual(admin.name, 'Admin Tester');

  const normal = db.createUser({
    name: 'Normal User',
    email: 'user@test.local',
    passwordHash: 'hash',
    preferences: {},
  });
  assert.strictEqual(normal.role, 'user', 'Default role should be user');

  const settingValue = '+15550001111,+15550002222';
  db.setSetting('smsNotifyNumbers', settingValue);
  const loaded = db.getSetting('smsNotifyNumbers');
  assert.strictEqual(loaded, settingValue, 'Saved setting should be readable');

  console.log('All tests passed.');
  process.exit(0);
})().catch((error) => {
  console.error('Test failure:', error);
  process.exit(1);
});
