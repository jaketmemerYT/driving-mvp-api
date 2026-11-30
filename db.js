const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { nanoid } = require('nanoid');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.sqlite');
const LEGACY_JSON_FILE = path.join(__dirname, 'db.json');

function serialize(value) {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

function parse(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function safeUser(row) {
  if (!row) return null;
  const { passwordHash, ...user } = row;
  return {
    ...user,
    preferences: parse(user.preferences, {}),
  };
}

function ensureColumn(table, columnName, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(col => col.name === columnName)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${columnName} ${definition}`).run();
  }
}

function getSetting(key) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  const existing = db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key);
  if (existing) {
    db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(value, key);
  } else {
    db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(key, value);
  }
  return value;
}

const db = new Database(DB_FILE, { fileMustExist: false });
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function ensureSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE,
      passwordHash TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      preferences TEXT NOT NULL,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      isPrivate INTEGER NOT NULL DEFAULT 0,
      categoryIds TEXT,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS groupMembers (
      groupId TEXT NOT NULL,
      userId TEXT NOT NULL,
      PRIMARY KEY(groupId, userId),
      FOREIGN KEY(groupId) REFERENCES groups(id) ON DELETE CASCADE,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS trailheads (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      coords TEXT NOT NULL,
      endCoords TEXT,
      waypoints TEXT,
      route TEXT NOT NULL,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trailCategories (
      trailId TEXT NOT NULL,
      categoryId TEXT NOT NULL,
      PRIMARY KEY(trailId, categoryId),
      FOREIGN KEY(trailId) REFERENCES trailheads(id) ON DELETE CASCADE,
      FOREIGN KEY(categoryId) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS groupTrails (
      trailId TEXT NOT NULL,
      groupId TEXT NOT NULL,
      PRIMARY KEY(trailId, groupId),
      FOREIGN KEY(trailId) REFERENCES trailheads(id) ON DELETE CASCADE,
      FOREIGN KEY(groupId) REFERENCES groups(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id TEXT PRIMARY KEY,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      year INTEGER NOT NULL,
      userId TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      photoPath TEXT,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS routes (
      id TEXT PRIMARY KEY,
      trailId TEXT NOT NULL,
      name TEXT,
      coords TEXT NOT NULL,
      duration REAL NOT NULL,
      distance REAL NOT NULL,
      avgSpeed REAL NOT NULL,
      minSpeed REAL NOT NULL,
      maxSpeed REAL NOT NULL,
      driftStatus TEXT NOT NULL DEFAULT 'pass',
      maxDeviationM REAL NOT NULL DEFAULT 0,
      vehicleId TEXT NOT NULL,
      userId TEXT NOT NULL,
      groupId TEXT,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY(trailId) REFERENCES trailheads(id) ON DELETE CASCADE,
      FOREIGN KEY(vehicleId) REFERENCES vehicles(id) ON DELETE CASCADE,
      FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(groupId) REFERENCES groups(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS routeCertifications (
      id TEXT PRIMARY KEY,
      routeId TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      badge TEXT,
      detector TEXT,
      criteriaVersion TEXT,
      detectionRate REAL,
      falseAlarmRate REAL,
      missRate REAL,
      firstDetectionLatencyS REAL,
      availableFrames INTEGER,
      unavailableFrames INTEGER,
      reportPath TEXT,
      resultsPath TEXT,
      notes TEXT,
      assumptions TEXT,
      metadata TEXT,
      generatedAt TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      FOREIGN KEY(routeId) REFERENCES routes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS routeSignalAnalyses (
      id TEXT PRIMARY KEY,
      routeId TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      waypointSummary TEXT NOT NULL,
      observations TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      FOREIGN KEY(routeId) REFERENCES routes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS routeAnalysisJobs (
      id TEXT PRIMARY KEY,
      routeId TEXT NOT NULL,
      requestedByUserId TEXT,
      status TEXT NOT NULL,
      errorMessage TEXT,
      reportPath TEXT,
      resultsPath TEXT,
      reportUrl TEXT,
      metadata TEXT,
      createdAt INTEGER NOT NULL,
      startedAt INTEGER,
      completedAt INTEGER,
      updatedAt INTEGER NOT NULL,
      FOREIGN KEY(routeId) REFERENCES routes(id) ON DELETE CASCADE,
      FOREIGN KEY(requestedByUserId) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS routeRfSamples (
      routeId TEXT NOT NULL,
      sampleIndex INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('simulated','measured')),
      instrumentId TEXT,
      timestamp INTEGER,
      elapsedS REAL,
      latitude REAL,
      longitude REAL,
      gpsAccuracyM REAL,
      networkType TEXT,
      cellularGeneration TEXT,
      isConnected INTEGER,
      linkLatencyMs REAL,
      cellularRssiDbm REAL,
      snrDb REAL,
      linkScore REAL,
      beaconId TEXT,
      beaconDistanceM REAL,
      beaconRssiDbm REAL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (routeId, sampleIndex, source),
      FOREIGN KEY(routeId) REFERENCES routes(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_routeRfSamples_route ON routeRfSamples(routeId, sampleIndex);

    CREATE TABLE IF NOT EXISTS routeCheckpoints (
      id TEXT PRIMARY KEY,
      routeId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'auto',
      label TEXT NOT NULL,
      note TEXT,
      sampleIndex INTEGER NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      distanceM REAL NOT NULL DEFAULT 0,
      elapsedS REAL NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL,
      FOREIGN KEY(routeId) REFERENCES routes(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_routeCheckpoints_route ON routeCheckpoints(routeId, seq);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS groupInvitations (
      id TEXT PRIMARY KEY,
      groupId TEXT NOT NULL,
      fromUserId TEXT NOT NULL,
      toUserId TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      timestamp INTEGER NOT NULL,
      UNIQUE(groupId, fromUserId, toUserId),
      FOREIGN KEY(groupId) REFERENCES groups(id) ON DELETE CASCADE,
      FOREIGN KEY(fromUserId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(toUserId) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  ensureColumn('users', 'role', "TEXT NOT NULL DEFAULT 'user'");
  ensureColumn('app_settings', 'value', 'TEXT');
  ensureColumn('trailheads', 'waypoints', 'TEXT');
  ensureColumn('routes', 'name', 'TEXT');
  ensureColumn('routes', 'driftStatus', "TEXT NOT NULL DEFAULT 'pass'");
  ensureColumn('routes', 'maxDeviationM', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('routeSignalAnalyses', 'rfSummary', 'TEXT');
  seedDefaults();
}

function seedDefaults() {
  const categoryCount = db.prepare('SELECT COUNT(*) AS count FROM categories').get().count;
  if (categoryCount === 0) {
    const stmt = db.prepare('INSERT INTO categories (id, name) VALUES (?, ?)');
    const defaults = [
      ['c1', 'Scenic'],
      ['c2', 'Challenging'],
      ['c3', 'Off-Road'],
    ];
    const insert = db.transaction(rows => rows.forEach(([id, name]) => stmt.run(id, name)));
    insert(defaults);
  }

  const groupCount = db.prepare('SELECT COUNT(*) AS count FROM groups').get().count;
  if (groupCount === 0) {
    db.prepare(
      'INSERT INTO groups (id, name, isPrivate, categoryIds, timestamp) VALUES (?, ?, ?, ?, ?)'
    ).run('g_all', 'All Riders', 0, serialize([]), Date.now());
  }

  const trailCount = db.prepare('SELECT COUNT(*) AS count FROM trailheads').get().count;
  if (trailCount === 0) {
    const insertTrail = db.prepare(
      'INSERT INTO trailheads (id, name, difficulty, coords, endCoords, route, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );

    const trails = [
      {
        id: 't1',
        name: 'River Bend Loop',
        difficulty: 'easy',
        coords: { latitude: 45.4113446, longitude: -122.8243322 },
        endCoords: null,
        route: []
      },
      {
        id: 't2',
        name: 'Coastal Drive',
        difficulty: 'intermediate',
        coords: { latitude: 36.62, longitude: -121.9 },
        endCoords: null,
        route: []
      },
      {
        id: 't3',
        name: 'Mountain Pass',
        difficulty: 'advanced',
        coords: { latitude: 39.7392, longitude: -119.9373 },
        endCoords: null,
        route: []
      }
    ];

    const insert = db.transaction(items => items.forEach(trail => {
      insertTrail.run(
        trail.id,
        trail.name,
        trail.difficulty,
        serialize(trail.coords),
        serialize(trail.endCoords),
        serialize(trail.route),
        Date.now()
      );
    }));
    insert(trails);
  }
}

function importLegacyJson() {
  if (process.env.SKIP_LEGACY_IMPORT === 'true') return;
  if (!fs.existsSync(LEGACY_JSON_FILE)) return;
  const meta = db.prepare('PRAGMA quick_check').get();
  if (!meta) return;

  const counts = {
    users: db.prepare('SELECT COUNT(*) AS count FROM users').get().count,
    categories: db.prepare('SELECT COUNT(*) AS count FROM categories').get().count,
    groups: db.prepare('SELECT COUNT(*) AS count FROM groups').get().count,
    trailheads: db.prepare('SELECT COUNT(*) AS count FROM trailheads').get().count,
    routes: db.prepare('SELECT COUNT(*) AS count FROM routes').get().count,
    vehicles: db.prepare('SELECT COUNT(*) AS count FROM vehicles').get().count,
  };

  const hasData = Object.values(counts).some((value) => value > 0);
  if (hasData) return;

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(LEGACY_JSON_FILE, 'utf8'));
  } catch {
    return;
  }

  const tx = db.transaction(data => {
    if (Array.isArray(data.users)) {
      const stmt = db.prepare(
        'INSERT INTO users (id, name, email, passwordHash, role, preferences, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      data.users.forEach(u => stmt.run(
        u.id || nanoid(),
        u.name || 'Unknown',
        u.email || null,
        null,
        u.role || 'user',
        serialize(u.preferences || {}),
        u.timestamp || Date.now()
      ));
    }

    if (Array.isArray(data.vehicles)) {
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO vehicles (id, make, model, year, userId, timestamp, photoPath) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      data.vehicles.forEach(v => stmt.run(
        v.id || nanoid(),
        v.make || 'Unknown',
        v.model || 'Unknown',
        Number(v.year) || 0,
        v.userId || null,
        v.timestamp || Date.now(),
        v.photoPath || null
      ));
    }

    if (Array.isArray(data.groups)) {
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO groups (id, name, isPrivate, categoryIds, timestamp) VALUES (?, ?, ?, ?, ?)'
      );
      data.groups.forEach(g => stmt.run(
        g.id || nanoid(),
        g.name || 'Group',
        g.isPrivate ? 1 : 0,
        serialize(Array.isArray(g.categoryIds) ? g.categoryIds : []),
        Date.now()
      ));
    }

    if (Array.isArray(data.groupMembers)) {
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO groupMembers (groupId, userId) VALUES (?, ?)'
      );
      data.groupMembers.forEach(gm => stmt.run(gm.groupId, gm.userId));
    }

    if (Array.isArray(data.categories)) {
      const stmt = db.prepare('INSERT OR IGNORE INTO categories (id, name) VALUES (?, ?)');
      data.categories.forEach(c => stmt.run(c.id || nanoid(), c.name || 'Category'));
    }

    if (Array.isArray(data.trailCategories)) {
      const stmt = db.prepare('INSERT OR IGNORE INTO trailCategories (trailId, categoryId) VALUES (?, ?)');
      data.trailCategories.forEach(tc => stmt.run(tc.trailId, tc.categoryId));
    }

    if (Array.isArray(data.groupTrails)) {
      const stmt = db.prepare('INSERT OR IGNORE INTO groupTrails (trailId, groupId) VALUES (?, ?)');
      data.groupTrails.forEach(gt => stmt.run(gt.trailId, gt.groupId));
    }

    if (Array.isArray(data.trailheads)) {
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO trailheads (id, name, difficulty, coords, endCoords, route, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      data.trailheads.forEach(t => stmt.run(
        t.id || nanoid(),
        t.name || 'Trail',
        t.difficulty || 'Unknown',
        serialize(t.coords || { latitude: 0, longitude: 0 }),
        serialize(t.endCoords || null),
        serialize(Array.isArray(t.route) ? t.route : []),
        Date.now()
      ));
    }

    if (Array.isArray(data.routes)) {
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO routes (id, trailId, name, coords, duration, distance, avgSpeed, minSpeed, maxSpeed, vehicleId, userId, groupId, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      data.routes.forEach(r => stmt.run(
        r.id || nanoid(),
        r.trailId || null,
        r.name || null,
        serialize(Array.isArray(r.coords) ? r.coords : []),
        Number(r.duration) || 0,
        Number(r.distance) || 0,
        Number(r.avgSpeed) || 0,
        Number(r.minSpeed) || 0,
        Number(r.maxSpeed) || 0,
        r.vehicleId || null,
        r.userId || null,
        r.groupId || null,
        r.timestamp || Date.now()
      ));
    }
  });

  tx(raw);
}

function getUsers() {
  return db.prepare('SELECT id, name, email, role, preferences, timestamp FROM users ORDER BY name COLLATE NOCASE').all().map(safeUser);
}

function getUser(id) {
  return safeUser(db.prepare('SELECT id, name, email, role, preferences, timestamp FROM users WHERE id = ?').get(id));
}

function findUserByEmail(email) {
  if (!email) return null;
  return safeUser(db.prepare('SELECT id, name, email, role, preferences, timestamp FROM users WHERE LOWER(email) = LOWER(?)').get(email));
}

function findUserByEmailWithHash(email) {
  if (!email) return null;
  return db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email);
}

function createUser({ name, email, passwordHash, preferences, role = 'user' }) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare(
    'INSERT INTO users (id, name, email, passwordHash, role, preferences, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, name, email || null, passwordHash || null, role, serialize(preferences || {}), timestamp);
  return getUser(id);
}

function updateUser(id, { name, email, passwordHash, role }) {
  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!current) return null;
  const updatedName = name || current.name;
  const updatedEmail = email === undefined ? current.email : email;
  const updatedPassword = passwordHash === undefined ? current.passwordHash : passwordHash;
  const updatedRole = role === undefined ? current.role : role;
  db.prepare(
    'UPDATE users SET name = ?, email = ?, passwordHash = ?, role = ?, preferences = ?, timestamp = ? WHERE id = ?'
  ).run(
    updatedName,
    updatedEmail,
    updatedPassword,
    updatedRole,
    serialize(parse(current.preferences, {})),
    Date.now(),
    id
  );
  return getUser(id);
}

function updateUserPreferences(id, preferences) {
  const current = db.prepare('SELECT preferences FROM users WHERE id = ?').get(id);
  if (!current) return null;
  db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(serialize(preferences || {}), id);
  return getUser(id);
}

function deleteUser(id) {
  return db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
}

function getCategories() {
  return db.prepare('SELECT id, name FROM categories ORDER BY name COLLATE NOCASE').all();
}

function createCategory(name) {
  const id = nanoid();
  db.prepare('INSERT INTO categories (id, name) VALUES (?, ?)').run(id, name);
  return { id, name };
}

function getTrailheads() {
  return db.prepare('SELECT * FROM trailheads ORDER BY name COLLATE NOCASE').all().map(row => ({
    ...row,
    coords: parse(row.coords, {}),
    endCoords: parse(row.endCoords, null),
    waypoints: parse(row.waypoints, []),
    route: parse(row.route, []),
  }));
}

function getTrailhead(id) {
  const row = db.prepare('SELECT * FROM trailheads WHERE id = ?').get(id);
  if (!row) return null;
  return {
    ...row,
    coords: parse(row.coords, {}),
    endCoords: parse(row.endCoords, null),
    waypoints: parse(row.waypoints, []),
    route: parse(row.route, []),
  };
}

function createTrailhead({ name, difficulty, coords, endCoords, waypoints, route }) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare(
    'INSERT INTO trailheads (id, name, difficulty, coords, endCoords, waypoints, route, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    name,
    difficulty,
    serialize(coords),
    serialize(endCoords || null),
    serialize(waypoints || []),
    serialize(route || []),
    timestamp
  );
  return getTrailhead(id);
}

function getTrailCategories(trailId) {
  return db.prepare(
    `SELECT c.id, c.name FROM categories c
      INNER JOIN trailCategories tc ON tc.categoryId = c.id
      WHERE tc.trailId = ? ORDER BY c.name COLLATE NOCASE`
  ).all(trailId);
}

function addTrailCategory(trailId, categoryId) {
  db.prepare('INSERT OR IGNORE INTO trailCategories (trailId, categoryId) VALUES (?, ?)').run(trailId, categoryId);
}

function removeTrailCategory(trailId, categoryId) {
  db.prepare('DELETE FROM trailCategories WHERE trailId = ? AND categoryId = ?').run(trailId, categoryId);
}

function getTrailGroups(trailId) {
  return db.prepare(
    `SELECT g.id, g.name, g.isPrivate, g.categoryIds FROM groups g
      INNER JOIN groupTrails gt ON gt.groupId = g.id
      WHERE gt.trailId = ? ORDER BY g.name COLLATE NOCASE`
  ).all(trailId).map(g => ({ ...g, isPrivate: !!g.isPrivate, categoryIds: parse(g.categoryIds, []) }));
}

function addTrailGroup(trailId, groupId) {
  db.prepare('INSERT OR IGNORE INTO groupTrails (trailId, groupId) VALUES (?, ?)').run(trailId, groupId);
}

function removeTrailGroup(trailId, groupId) {
  db.prepare('DELETE FROM groupTrails WHERE trailId = ? AND groupId = ?').run(trailId, groupId);
}

function getGroups() {
  return db.prepare('SELECT id, name, isPrivate, categoryIds, timestamp FROM groups ORDER BY name COLLATE NOCASE').all()
    .map(g => ({ ...g, isPrivate: !!g.isPrivate, categoryIds: parse(g.categoryIds, []) }));
}

function getGroup(gid) {
  const row = db.prepare('SELECT id, name, isPrivate, categoryIds, timestamp FROM groups WHERE id = ?').get(gid);
  return row ? { ...row, isPrivate: !!row.isPrivate, categoryIds: parse(row.categoryIds, []) } : null;
}

function createGroup({ name, isPrivate, categoryIds }) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare('INSERT INTO groups (id, name, isPrivate, categoryIds, timestamp) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, isPrivate ? 1 : 0, serialize(categoryIds || []), timestamp);
  return getGroup(id);
}

function getGroupUsers(gid) {
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.preferences, u.timestamp FROM users u
      INNER JOIN groupMembers gm ON gm.userId = u.id
      WHERE gm.groupId = ? ORDER BY u.name COLLATE NOCASE`
  ).all(gid).map(safeUser);
}

function addGroupUser(gid, userId) {
  db.prepare('INSERT OR IGNORE INTO groupMembers (groupId, userId) VALUES (?, ?)').run(gid, userId);
}

function removeGroupUser(gid, uid) {
  db.prepare('DELETE FROM groupMembers WHERE groupId = ? AND userId = ?').run(gid, uid);
}

function getGroupInvitations(userId, status = 'pending') {
  const query = status === 'all'
    ? `SELECT gi.id, gi.groupId, gi.fromUserId, gi.toUserId, gi.status, gi.timestamp,
             u.name as fromUserName, g.name as groupName
       FROM groupInvitations gi
       INNER JOIN users u ON u.id = gi.fromUserId
       INNER JOIN groups g ON g.id = gi.groupId
       WHERE gi.toUserId = ?
       ORDER BY gi.timestamp DESC`
    : `SELECT gi.id, gi.groupId, gi.fromUserId, gi.toUserId, gi.status, gi.timestamp,
             u.name as fromUserName, g.name as groupName
       FROM groupInvitations gi
       INNER JOIN users u ON u.id = gi.fromUserId
       INNER JOIN groups g ON g.id = gi.groupId
       WHERE gi.toUserId = ? AND gi.status = ?
       ORDER BY gi.timestamp DESC`;

  return status === 'all'
    ? db.prepare(query).all(userId)
    : db.prepare(query).all(userId, status);
}

function createGroupInvitation(groupId, fromUserId, toUserId) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare(
    'INSERT INTO groupInvitations (id, groupId, fromUserId, toUserId, status, timestamp) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, groupId, fromUserId, toUserId, 'pending', timestamp);
  return getGroupInvitation(id);
}

function getGroupInvitation(inviteId) {
  const row = db.prepare(
    `SELECT gi.id, gi.groupId, gi.fromUserId, gi.toUserId, gi.status, gi.timestamp,
             u.name as fromUserName, g.name as groupName
      FROM groupInvitations gi
      INNER JOIN users u ON u.id = gi.fromUserId
      INNER JOIN groups g ON g.id = gi.groupId
      WHERE gi.id = ?`
  ).get(inviteId);
  return row || null;
}

function acceptGroupInvitation(inviteId) {
  const invite = db.prepare('SELECT groupId, toUserId FROM groupInvitations WHERE id = ?').get(inviteId);
  if (!invite) return false;

  const tx = db.transaction(() => {
    db.prepare('UPDATE groupInvitations SET status = ? WHERE id = ?').run('accepted', inviteId);
    db.prepare('INSERT OR IGNORE INTO groupMembers (groupId, userId) VALUES (?, ?)').run(invite.groupId, invite.toUserId);
  });
  tx();
  return true;
}

function declineGroupInvitation(inviteId) {
  db.prepare('UPDATE groupInvitations SET status = ? WHERE id = ?').run('declined', inviteId);
  return true;
}

function cancelGroupInvitation(inviteId) {
  db.prepare('DELETE FROM groupInvitations WHERE id = ?').run(inviteId);
  return true;
}

function getVehicles({ userId }) {
  let stmt = db.prepare('SELECT * FROM vehicles ORDER BY timestamp DESC');
  if (userId) {
    stmt = db.prepare('SELECT * FROM vehicles WHERE userId = ? ORDER BY timestamp DESC');
    return stmt.all(userId);
  }
  return stmt.all();
}

function getVehicle(id) {
  return db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
}

function createVehicle({ make, model, year, userId }) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare(
    'INSERT INTO vehicles (id, make, model, year, userId, timestamp) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, make, model, year, userId, timestamp);
  return getVehicle(id);
}

function updateVehiclePhotoPath(id, photoPath) {
  db.prepare('UPDATE vehicles SET photoPath = ? WHERE id = ?').run(photoPath, id);
  return getVehicle(id);
}

function deleteVehicle(id) {
  return db.prepare('DELETE FROM vehicles WHERE id = ?').run(id).changes > 0;
}

function getRoutes(filters = {}) {
  let stmt = db.prepare('SELECT * FROM routes ORDER BY timestamp DESC');
  if (filters.userId && filters.trailId) {
    stmt = db.prepare('SELECT * FROM routes WHERE userId = ? AND trailId = ? ORDER BY timestamp DESC');
    return stmt.all(filters.userId, filters.trailId).map(row => ({ ...row, coords: parse(row.coords, []) }));
  }
  if (filters.userId) {
    stmt = db.prepare('SELECT * FROM routes WHERE userId = ? ORDER BY timestamp DESC');
    return stmt.all(filters.userId).map(row => ({ ...row, coords: parse(row.coords, []) }));
  }
  if (filters.trailId) {
    stmt = db.prepare('SELECT * FROM routes WHERE trailId = ? ORDER BY timestamp DESC');
    return stmt.all(filters.trailId).map(row => ({ ...row, coords: parse(row.coords, []) }));
  }
  return stmt.all().map(row => ({ ...row, coords: parse(row.coords, []) }));
}

function getRoute(id) {
  const row = db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
  return row ? { ...row, coords: parse(row.coords, []) } : null;
}

function createRoute({
  trailId,
  name,
  coords,
  duration,
  avgSpeed,
  vehicleId,
  groupId,
  userId,
  distance,
  minSpeed,
  maxSpeed,
  driftStatus,
  maxDeviationM,
}) {
  const id = nanoid();
  const timestamp = Date.now();
  db.prepare(
    `INSERT INTO routes (id, trailId, name, coords, duration, distance, avgSpeed, minSpeed, maxSpeed, driftStatus, maxDeviationM, vehicleId, userId, groupId, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    trailId,
    name || null,
    serialize(coords),
    duration,
    distance,
    avgSpeed,
    minSpeed,
    maxSpeed,
    driftStatus || 'pass',
    Number.isFinite(Number(maxDeviationM)) ? Number(maxDeviationM) : 0,
    vehicleId,
    userId,
    groupId || null,
    timestamp
  );
  return getRoute(id);
}

const rfLib = require('./rfTelemetry');

function rfRowToSample(r) {
  return { ...r, isConnected: r.isConnected === null ? null : !!r.isConnected };
}

function getRouteRfSamples(routeId, { source } = {}) {
  const rows = source
    ? db.prepare('SELECT * FROM routeRfSamples WHERE routeId = ? AND source = ? ORDER BY sampleIndex').all(routeId, source)
    : db.prepare('SELECT * FROM routeRfSamples WHERE routeId = ? ORDER BY sampleIndex, source').all(routeId);
  return rows.map(rfRowToSample);
}

function replaceRouteRfSamples(routeId, source, samples, { instrumentId = null, replace = true } = {}) {
  const now = Date.now();
  const del = db.prepare('DELETE FROM routeRfSamples WHERE routeId = ? AND source = ?');
  const ins = db.prepare(
    `INSERT OR REPLACE INTO routeRfSamples (routeId, sampleIndex, source, instrumentId, timestamp, elapsedS, latitude, longitude,
       gpsAccuracyM, networkType, cellularGeneration, isConnected, linkLatencyMs, cellularRssiDbm, snrDb, linkScore,
       beaconId, beaconDistanceM, beaconRssiDbm, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  db.transaction(() => {
    if (replace) del.run(routeId, source);
    for (const s of samples) {
      ins.run(routeId, s.sampleIndex, source, instrumentId, s.timestamp ?? null, s.elapsedS ?? null, s.latitude ?? null, s.longitude ?? null,
        s.gpsAccuracyM ?? null, s.networkType ?? null, s.cellularGeneration ?? null,
        s.isConnected === null || s.isConnected === undefined ? null : s.isConnected ? 1 : 0,
        s.linkLatencyMs ?? null, s.cellularRssiDbm ?? null, s.snrDb ?? null, s.linkScore ?? null,
        s.beaconId ?? null, s.beaconDistanceM ?? null, s.beaconRssiDbm ?? null, now);
    }
  })();
  return samples.length;
}

function getRouteCheckpoints(routeId) {
  return db.prepare('SELECT * FROM routeCheckpoints WHERE routeId = ? ORDER BY sampleIndex, seq').all(routeId);
}

function getRouteCheckpoint(routeId, id) {
  return db.prepare('SELECT * FROM routeCheckpoints WHERE routeId = ? AND id = ?').get(routeId, id) || null;
}

function addRouteCheckpoint(routeId, cp) {
  const id = nanoid();
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM routeCheckpoints WHERE routeId = ?').get(routeId).m || 0) + 1;
  db.prepare(
    `INSERT INTO routeCheckpoints (id, routeId, seq, kind, label, note, sampleIndex, latitude, longitude, distanceM, elapsedS, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, routeId, cp.seq ?? seq, cp.kind || 'auto', cp.label, cp.note ?? null, cp.sampleIndex, cp.latitude, cp.longitude, cp.distanceM ?? 0, cp.elapsedS ?? 0, Date.now());
  return getRouteCheckpoint(routeId, id);
}

function updateRouteCheckpoint(routeId, id, { label, note }) {
  const cur = getRouteCheckpoint(routeId, id);
  if (!cur) return null;
  db.prepare('UPDATE routeCheckpoints SET label = ?, note = ? WHERE id = ?').run(label ?? cur.label, note === undefined ? cur.note : note, id);
  return getRouteCheckpoint(routeId, id);
}

function deleteRouteCheckpoint(routeId, id) {
  return db.prepare('DELETE FROM routeCheckpoints WHERE routeId = ? AND id = ?').run(routeId, id).changes > 0;
}

// Regenerates the evenly spaced auto checkpoints; user-designated checkpoints are kept.
function generateRouteCheckpoints(routeId, count = rfLib.DEFAULT_CHECKPOINT_COUNT) {
  const route = getRoute(routeId);
  if (!route) return null;
  const built = rfLib.buildCheckpoints({ coords: route.coords, duration: route.duration, count });
  db.transaction(() => {
    db.prepare("DELETE FROM routeCheckpoints WHERE routeId = ? AND kind = 'auto'").run(routeId);
    built.forEach((cp) => addRouteCheckpoint(routeId, cp));
  })();
  return getRouteCheckpoints(routeId);
}

function trailBeacons(trailId) {
  const trail = getTrailhead(trailId);
  const wps = Array.isArray(trail?.waypoints) ? trail.waypoints : [];
  return wps
    .filter((w) => Number.isFinite(Number(w?.latitude)) && Number.isFinite(Number(w?.longitude)))
    .map((w, i) => ({ id: w.id || `wp_${i + 1}`, latitude: Number(w.latitude), longitude: Number(w.longitude) }));
}

function simulateRouteRf(routeId, { profile, seed } = {}) {
  const route = getRoute(routeId);
  if (!route || !route.coords.length) return null;
  const samples = rfLib.simulateSamples({ routeId, coords: route.coords, duration: route.duration, beacons: trailBeacons(route.trailId), profile, seed });
  replaceRouteRfSamples(routeId, 'simulated', samples, { instrumentId: `sim:${profile || 'rural'}` });
  if (!getRouteCheckpoints(routeId).length) generateRouteCheckpoints(routeId);
  return samples.length;
}

// Enriches legacy runs that have no RF data. Original route coords are left untouched.
function backfillRouteRf() {
  const ids = db
    .prepare(`SELECT r.id FROM routes r WHERE NOT EXISTS (SELECT 1 FROM routeRfSamples s WHERE s.routeId = r.id)`)
    .all()
    .map((r) => r.id);
  let enriched = 0;
  for (const id of ids) {
    try {
      if (simulateRouteRf(id)) enriched++;
    } catch (err) {
      console.error(`RF backfill skipped route ${id}:`, err.message);
    }
  }
  const cpIds = db
    .prepare(`SELECT r.id FROM routes r WHERE NOT EXISTS (SELECT 1 FROM routeCheckpoints c WHERE c.routeId = r.id)`)
    .all();
  for (const { id } of cpIds) generateRouteCheckpoints(id);
  return { enriched, checkpointed: cpIds.length };
}

function getLeaderboard(trailId, limit = 5) {
  return db.prepare(
    `SELECT * FROM routes WHERE trailId = ? AND driftStatus = 'pass' ORDER BY duration ASC LIMIT ?`
  ).all(trailId, limit).map(row => ({ ...row, coords: parse(row.coords, []) }));
}

function getRouteCertification(routeId) {
  const row = db.prepare('SELECT * FROM routeCertifications WHERE routeId = ?').get(routeId);
  if (!row) return null;
  return {
    ...row,
    assumptions: parse(row.assumptions, []),
    metadata: parse(row.metadata, {}),
  };
}

function getRouteCertifications(routeIds = []) {
  if (!Array.isArray(routeIds) || routeIds.length === 0) return {};
  const placeholders = routeIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM routeCertifications WHERE routeId IN (${placeholders})`).all(...routeIds);
  const out = {};
  rows.forEach((row) => {
    out[row.routeId] = {
      ...row,
      assumptions: parse(row.assumptions, []),
      metadata: parse(row.metadata, {}),
    };
  });
  return out;
}

function upsertRouteCertification(routeId, payload) {
  const now = Date.now();
  const existing = db.prepare('SELECT id FROM routeCertifications WHERE routeId = ?').get(routeId);
  const fields = {
    status: payload.status,
    badge: payload.badge || null,
    detector: payload.detector || null,
    criteriaVersion: payload.criteriaVersion || null,
    detectionRate: payload.detectionRate == null ? null : Number(payload.detectionRate),
    falseAlarmRate: payload.falseAlarmRate == null ? null : Number(payload.falseAlarmRate),
    missRate: payload.missRate == null ? null : Number(payload.missRate),
    firstDetectionLatencyS: payload.firstDetectionLatencyS == null ? null : Number(payload.firstDetectionLatencyS),
    availableFrames: payload.availableFrames == null ? null : Number(payload.availableFrames),
    unavailableFrames: payload.unavailableFrames == null ? null : Number(payload.unavailableFrames),
    reportPath: payload.reportPath || null,
    resultsPath: payload.resultsPath || null,
    notes: payload.notes || null,
    assumptions: serialize(Array.isArray(payload.assumptions) ? payload.assumptions : []),
    metadata: serialize(payload.metadata || {}),
    generatedAt: payload.generatedAt || null,
  };

  if (existing) {
    db.prepare(
      `UPDATE routeCertifications
       SET status = ?, badge = ?, detector = ?, criteriaVersion = ?, detectionRate = ?, falseAlarmRate = ?, missRate = ?,
           firstDetectionLatencyS = ?, availableFrames = ?, unavailableFrames = ?, reportPath = ?, resultsPath = ?,
           notes = ?, assumptions = ?, metadata = ?, generatedAt = ?, updatedAt = ?
       WHERE routeId = ?`
    ).run(
      fields.status,
      fields.badge,
      fields.detector,
      fields.criteriaVersion,
      fields.detectionRate,
      fields.falseAlarmRate,
      fields.missRate,
      fields.firstDetectionLatencyS,
      fields.availableFrames,
      fields.unavailableFrames,
      fields.reportPath,
      fields.resultsPath,
      fields.notes,
      fields.assumptions,
      fields.metadata,
      fields.generatedAt,
      now,
      routeId
    );
  } else {
    db.prepare(
      `INSERT INTO routeCertifications (
        id, routeId, status, badge, detector, criteriaVersion, detectionRate, falseAlarmRate, missRate,
        firstDetectionLatencyS, availableFrames, unavailableFrames, reportPath, resultsPath, notes,
        assumptions, metadata, generatedAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      nanoid(),
      routeId,
      fields.status,
      fields.badge,
      fields.detector,
      fields.criteriaVersion,
      fields.detectionRate,
      fields.falseAlarmRate,
      fields.missRate,
      fields.firstDetectionLatencyS,
      fields.availableFrames,
      fields.unavailableFrames,
      fields.reportPath,
      fields.resultsPath,
      fields.notes,
      fields.assumptions,
      fields.metadata,
      fields.generatedAt,
      now,
      now
    );
  }

  return getRouteCertification(routeId);
}

function getRouteSignalAnalysis(routeId) {
  const row = db.prepare('SELECT * FROM routeSignalAnalyses WHERE routeId = ?').get(routeId);
  if (!row) return null;
  return {
    ...row,
    waypointSummary: parse(row.waypointSummary, {}),
    observations: parse(row.observations, []),
    rfSummary: parse(row.rfSummary, null),
  };
}

function getRouteSignalAnalyses(routeIds = []) {
  if (!Array.isArray(routeIds) || routeIds.length === 0) return {};
  const placeholders = routeIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM routeSignalAnalyses WHERE routeId IN (${placeholders})`).all(...routeIds);
  const out = {};
  rows.forEach((row) => {
    out[row.routeId] = {
      ...row,
      waypointSummary: parse(row.waypointSummary, {}),
      observations: parse(row.observations, []),
      rfSummary: parse(row.rfSummary, null),
    };
  });
  return out;
}

function upsertRouteSignalAnalysis(routeId, payload) {
  const now = Date.now();
  const existing = db.prepare('SELECT id FROM routeSignalAnalyses WHERE routeId = ?').get(routeId);
  const status = payload.status || 'needs_review';
  const waypointSummary = serialize(payload.waypointSummary || {});
  const observations = serialize(Array.isArray(payload.observations) ? payload.observations : []);
  const rfSummary = payload.rfSummary && typeof payload.rfSummary === 'object' ? serialize(payload.rfSummary) : null;

  if (existing) {
    db.prepare(
      `UPDATE routeSignalAnalyses
       SET status = ?, waypointSummary = ?, observations = ?, rfSummary = ?, updatedAt = ?
       WHERE routeId = ?`
    ).run(status, waypointSummary, observations, rfSummary, now, routeId);
  } else {
    db.prepare(
      `INSERT INTO routeSignalAnalyses (
        id, routeId, status, waypointSummary, observations, rfSummary, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(nanoid(), routeId, status, waypointSummary, observations, rfSummary, now, now);
  }

  return getRouteSignalAnalysis(routeId);
}

function getRouteAnalysisJob(id) {
  const row = db.prepare('SELECT * FROM routeAnalysisJobs WHERE id = ?').get(id);
  if (!row) return null;
  return {
    ...row,
    metadata: parse(row.metadata, {}),
  };
}

function listRouteAnalysisJobs(routeId, limit = 20) {
  return db
    .prepare('SELECT * FROM routeAnalysisJobs WHERE routeId = ? ORDER BY createdAt DESC LIMIT ?')
    .all(routeId, Number(limit) || 20)
    .map((row) => ({
      ...row,
      metadata: parse(row.metadata, {}),
    }));
}

function getLatestRouteAnalysisJob(routeId) {
  const row = db
    .prepare('SELECT * FROM routeAnalysisJobs WHERE routeId = ? ORDER BY createdAt DESC LIMIT 1')
    .get(routeId);
  if (!row) return null;
  return {
    ...row,
    metadata: parse(row.metadata, {}),
  };
}

function getActiveRouteAnalysisJob(routeId) {
  const row = db
    .prepare(
      `SELECT * FROM routeAnalysisJobs
       WHERE routeId = ? AND status IN ('queued', 'running')
       ORDER BY createdAt DESC LIMIT 1`
    )
    .get(routeId);
  if (!row) return null;
  return {
    ...row,
    metadata: parse(row.metadata, {}),
  };
}

function createRouteAnalysisJob({ routeId, requestedByUserId = null, metadata = {} }) {
  const id = nanoid();
  const now = Date.now();
  db.prepare(
    `INSERT INTO routeAnalysisJobs
      (id, routeId, requestedByUserId, status, errorMessage, reportPath, resultsPath, reportUrl, metadata, createdAt, startedAt, completedAt, updatedAt)
      VALUES (?, ?, ?, 'queued', NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?)`
  ).run(id, routeId, requestedByUserId, serialize(metadata || {}), now, now);
  return getRouteAnalysisJob(id);
}

function getNextQueuedRouteAnalysisJob() {
  const row = db
    .prepare(
      `SELECT * FROM routeAnalysisJobs
       WHERE status = 'queued'
       ORDER BY createdAt ASC
       LIMIT 1`
    )
    .get();
  if (!row) return null;
  return {
    ...row,
    metadata: parse(row.metadata, {}),
  };
}

function markRouteAnalysisJobRunning(id, metadata = null) {
  const now = Date.now();
  const existing = getRouteAnalysisJob(id);
  if (!existing) return null;
  const mergedMetadata = metadata == null ? existing.metadata : { ...(existing.metadata || {}), ...(metadata || {}) };
  db.prepare(
    `UPDATE routeAnalysisJobs
     SET status = 'running', startedAt = ?, updatedAt = ?, metadata = ?
     WHERE id = ?`
  ).run(now, now, serialize(mergedMetadata), id);
  return getRouteAnalysisJob(id);
}

function completeRouteAnalysisJob(id, payload = {}) {
  const now = Date.now();
  const existing = getRouteAnalysisJob(id);
  if (!existing) return null;
  const mergedMetadata = payload.metadata == null ? existing.metadata : { ...(existing.metadata || {}), ...(payload.metadata || {}) };
  db.prepare(
    `UPDATE routeAnalysisJobs
     SET status = 'completed',
         errorMessage = NULL,
         reportPath = ?,
         resultsPath = ?,
         reportUrl = ?,
         metadata = ?,
         completedAt = ?,
         updatedAt = ?
     WHERE id = ?`
  ).run(
    payload.reportPath || null,
    payload.resultsPath || null,
    payload.reportUrl || null,
    serialize(mergedMetadata),
    now,
    now,
    id
  );
  return getRouteAnalysisJob(id);
}

function failRouteAnalysisJob(id, errorMessage, metadata = null) {
  const now = Date.now();
  const existing = getRouteAnalysisJob(id);
  if (!existing) return null;
  const mergedMetadata = metadata == null ? existing.metadata : { ...(existing.metadata || {}), ...(metadata || {}) };
  db.prepare(
    `UPDATE routeAnalysisJobs
     SET status = 'failed',
         errorMessage = ?,
         metadata = ?,
         completedAt = ?,
         updatedAt = ?
     WHERE id = ?`
  ).run(errorMessage || 'Unknown analysis failure', serialize(mergedMetadata), now, now, id);
  return getRouteAnalysisJob(id);
}

ensureSchema();
importLegacyJson();

module.exports = {
  ensureSchema,
  findUserByEmail,
  getUsers,
  getUser,
  createUser,
  updateUser,
  deleteUser,
  updateUserPreferences,
  getCategories,
  findUserByEmailWithHash,
  createCategory,
  getTrailheads,
  getTrailhead,
  createTrailhead,
  getTrailCategories,
  addTrailCategory,
  removeTrailCategory,
  getTrailGroups,
  addTrailGroup,
  removeTrailGroup,
  getGroups,
  getGroup,
  createGroup,
  getGroupUsers,
  addGroupUser,
  removeGroupUser,
  getGroupInvitations,
  createGroupInvitation,
  getGroupInvitation,
  acceptGroupInvitation,
  declineGroupInvitation,
  cancelGroupInvitation,
  getVehicles,
  getVehicle,
  createVehicle,
  updateVehiclePhotoPath,
  deleteVehicle,
  getRoutes,
  getRoute,
  createRoute,
  getLeaderboard,
  getRouteRfSamples,
  replaceRouteRfSamples,
  getRouteCheckpoints,
  getRouteCheckpoint,
  addRouteCheckpoint,
  updateRouteCheckpoint,
  deleteRouteCheckpoint,
  generateRouteCheckpoints,
  simulateRouteRf,
  backfillRouteRf,
  getRouteCertification,
  getRouteCertifications,
  upsertRouteCertification,
  getRouteSignalAnalysis,
  getRouteSignalAnalyses,
  upsertRouteSignalAnalysis,
  getRouteAnalysisJob,
  listRouteAnalysisJobs,
  getLatestRouteAnalysisJob,
  getActiveRouteAnalysisJob,
  createRouteAnalysisJob,
  getNextQueuedRouteAnalysisJob,
  markRouteAnalysisJobRunning,
  completeRouteAnalysisJob,
  failRouteAnalysisJob,
  getSetting,
  setSetting,
};
