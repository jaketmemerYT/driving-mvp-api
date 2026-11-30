require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const haversine = require('haversine-distance');
const multer = require('multer');
const db = require('./db');
const { sendSms, isTwilioConfigured } = require('./smsAlerts');

const app = express();
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '8mb' }));

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const VEHICLE_DIR = path.join(UPLOAD_DIR, 'vehicles');
fs.mkdirSync(VEHICLE_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is required. Set it in the API environment before starting the server.');
}
const JWT_EXPIRES_IN = '7d';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
const SMS_NOTIFY_SETTING_KEY = 'smsNotifyNumbers';
const CERTIFICATION_STATUSES = new Set(['pass', 'needs_review', 'fail']);
const SIGNAL_ANALYSIS_STATUSES = new Set(['pass', 'needs_review', 'fail']);
const TRAILSIGNAL_DIR = process.env.TRAILSIGNAL_DIR || path.resolve(__dirname, '..', 'driving-signal');
const TRAILSIGNAL_PYTHON = process.env.TRAILSIGNAL_PYTHON || 'python';
const TRAILSIGNAL_WORKER_ENABLED = process.env.TRAILSIGNAL_WORKER_ENABLED !== 'false';
const TRAILSIGNAL_AUTO_QUEUE = process.env.TRAILSIGNAL_AUTO_QUEUE === 'true';
const TRAILSIGNAL_OUTPUT_ROOT = path.join(UPLOAD_DIR, 'reports', 'trailsignal');
const TRAILSIGNAL_TIMEOUT_MS = Number(process.env.TRAILSIGNAL_TIMEOUT_MS || 120000);
let signalWorkerActive = false;
fs.mkdirSync(TRAILSIGNAL_OUTPUT_ROOT, { recursive: true });

app.use((req, res, next) => {
  const requestId = req.headers['x-request-id'] || `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = process.hrtime.bigint();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const logPayload = {
      ts: new Date().toISOString(),
      requestId,
      method: req.method,
      path: req.originalUrl || req.url,
      status: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
      userId: req.user?.id || null,
      ip: req.ip || null,
    };
    console.info('[request]', JSON.stringify(logPayload));
  });
  next();
});

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function normalizePhotoPathValue(raw) {
  if (!raw) return null;
  const s = toPosix(raw).trim();
  if (!s) return null;
  if (s.startsWith('http://') || s.startsWith('https://')) return s;

  const idx = s.lastIndexOf('/uploads/');
  if (idx !== -1) return s.slice(idx + '/uploads/'.length);

  const idx2 = s.lastIndexOf('uploads/');
  if (idx2 !== -1) return s.slice(idx2 + 'uploads/'.length);

  const idx3 = s.lastIndexOf('vehicles/');
  if (idx3 !== -1) return s.slice(idx3);

  return s.replace(/^\/+/, '');
}

function absUrl(req, p) {
  if (!p) return null;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const clean = toPosix(p);
  const pathPart = clean.startsWith('/') ? clean : `/${clean}`;
  return `${proto}://${host}${pathPart}`;
}
function parseJsonTail(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const idx = text.lastIndexOf('\n{');
  if (idx !== -1) {
    const tail = text.slice(idx + 1);
    try {
      return JSON.parse(tail);
    } catch {}
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function relativeUploadPath(absFilePath) {
  const normalizedUpload = toPosix(path.resolve(UPLOAD_DIR));
  const normalizedFile = toPosix(path.resolve(absFilePath || ''));
  if (!normalizedFile.startsWith(normalizedUpload)) return null;
  const rel = normalizedFile.slice(normalizedUpload.length).replace(/^\/+/, '');
  return rel || null;
}

function ensureRouteCanBeAnalyzed(routeId, user) {
  const route = db.getRoute(routeId);
  if (!route) {
    return { ok: false, status: 404, error: 'Route not found' };
  }
  if (user.id !== route.userId && user.role !== 'admin') {
    return { ok: false, status: 403, error: 'Cannot analyze a route you do not own' };
  }
  return { ok: true, route };
}

function buildAnalysisRequestMetadata(routeId, requestId, extras = {}) {
  const existing = db.getRouteCertification(routeId);
  return {
    requestedAt: new Date().toISOString(),
    requestId: requestId || null,
    previousCertificationStatus: existing?.status || null,
    previousBadge: existing?.badge || null,
    ...extras,
  };
}

async function executeRouteAnalysisJob(job) {
  const route = db.getRoute(job.routeId);
  if (!route) {
    throw new Error('Route no longer exists');
  }
  const routeOwner = db.getUser(route.userId);
  if (!routeOwner) {
    throw new Error('Route owner not found');
  }
  const ownerToken = createToken(routeOwner);
  const outputDir = path.join(TRAILSIGNAL_OUTPUT_ROOT, job.routeId, job.id);
  fs.mkdirSync(outputDir, { recursive: true });

  const args = [
    '-m',
    'trailsignal',
    'certify-api-route',
    '--api-base',
    process.env.TRAILSIGNAL_API_BASE || `http://127.0.0.1:${process.env.PORT || 3000}`,
    '--token',
    ownerToken,
    '--route-id',
    job.routeId,
    '--output-dir',
    outputDir,
  ];

  const commandMeta = {
    python: TRAILSIGNAL_PYTHON,
    args,
    cwd: TRAILSIGNAL_DIR,
    outputDir,
  };
  db.markRouteAnalysisJobRunning(job.id, { ...job.metadata, command: commandMeta });

  const execResult = await new Promise((resolve, reject) => {
    const child = spawn(TRAILSIGNAL_PYTHON, args, {
      cwd: TRAILSIGNAL_DIR,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      reject(new Error(`TrailSignal job timed out after ${TRAILSIGNAL_TIMEOUT_MS}ms`));
    }, TRAILSIGNAL_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk || '');
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk || '');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error(`TrailSignal exited with code ${code}`);
        err.stdout = stdout;
        err.stderr = stderr;
        err.code = code;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });

  const parsed = parseJsonTail(execResult.stdout);
  const reportAbs = path.join(outputDir, 'report.html');
  const resultsAbs = path.join(outputDir, 'results.json');
  if (!fs.existsSync(reportAbs) || !fs.existsSync(resultsAbs)) {
    throw new Error('TrailSignal did not produce expected report artifacts');
  }
  const reportRel = relativeUploadPath(reportAbs);
  const resultsRel = relativeUploadPath(resultsAbs);
  const reportUrl = reportRel ? `/uploads/${reportRel}` : null;
  const cert = db.getRouteCertification(job.routeId);
  if (cert) {
    db.upsertRouteCertification(job.routeId, {
      ...cert,
      assumptions: cert.assumptions,
      metadata: {
        ...(cert.metadata || {}),
        reportUrl,
        jobId: job.id,
      },
      reportPath: reportUrl || cert.reportPath || null,
      resultsPath: resultsRel ? `/uploads/${resultsRel}` : cert.resultsPath || null,
    });
  }

  const finalized = db.completeRouteAnalysisJob(job.id, {
    reportPath: reportRel ? `/uploads/${reportRel}` : null,
    resultsPath: resultsRel ? `/uploads/${resultsRel}` : null,
    reportUrl,
    metadata: {
      ...(job.metadata || {}),
      finalCertificationStatus: cert?.status || null,
      finalBadge: cert?.badge || null,
      parseSummary: parsed || null,
      stderr: execResult.stderr || null,
    },
  });
  console.info(
    '[route-analysis-job]',
    JSON.stringify({
      routeId: job.routeId,
      jobId: job.id,
      status: finalized?.status || 'completed',
      reportUrl: finalized?.reportUrl || null,
    })
  );
}

async function processRouteAnalysisQueue() {
  if (!TRAILSIGNAL_WORKER_ENABLED || signalWorkerActive) return;
  signalWorkerActive = true;
  try {
    while (true) {
      const next = db.getNextQueuedRouteAnalysisJob();
      if (!next) break;
      try {
        await executeRouteAnalysisJob(next);
      } catch (err) {
        console.error('Route analysis job failed:', err);
        db.failRouteAnalysisJob(next.id, err?.message || 'Unknown route analysis failure', {
          ...(next.metadata || {}),
          stderr: err?.stderr || null,
          stdout: err?.stdout || null,
        });
      }
    }
  } finally {
    signalWorkerActive = false;
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, VEHICLE_DIR),
    filename: (req, file, cb) => {
      const vid = req.params.vid || 'vehicle';
      const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
      cb(null, `${vid}_${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(jpe?g|png|webp|heic)$/i.test(file.mimetype);
    cb(ok ? null : new Error('Only image files are allowed'));
  },
});

function requireAuth(req, res, next) {
  const auth = req.headers.authorization?.split(' ');
  if (!auth || auth[0] !== 'Bearer' || !auth[1]) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    req.user = jwt.verify(auth[1], JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user?.role || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  next();
}

function createToken(user) {
  return jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role || 'user' },
    JWT_SECRET,
    {
      expiresIn: JWT_EXPIRES_IN,
    }
  );
}

function safeUser(user) {
  if (!user) return null;
  const { passwordHash, ...safe } = user;
  return safe;
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: Date.now() });
});

app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  if (!email?.trim()) return res.status(400).json({ error: 'Email required' });
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  if (db.findUserByEmail(email)) {
    return res.status(409).json({ error: 'Email already registered' });
  }

  const lowerEmail = email.trim().toLowerCase();
  const hasAdmin = db.getUsers().some((user) => user.role === 'admin');
  const role = !hasAdmin || ADMIN_EMAILS.includes(lowerEmail) ? 'admin' : 'user';

  const passwordHash = await bcrypt.hash(password, 10);
  const user = db.createUser({
    name: name.trim(),
    email: email.trim(),
    passwordHash,
    preferences: {},
    role,
  });
  const token = createToken(user);
  res.status(201).json({ user: safeUser(user), token });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email?.trim() || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }

  const row = db.findUserByEmailWithHash(email);
  if (!row || !row.passwordHash) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const valid = await bcrypt.compare(password, row.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const user = safeUser(row);
  const token = createToken(user);
  res.json({ user, token });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = db.getUser(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.get('/api/admin/settings', requireAuth, requireAdmin, (_req, res) => {
  const stored = db.getSetting(SMS_NOTIFY_SETTING_KEY);
  const values = stored
    ? stored.split(',').map((n) => n.trim()).filter(Boolean)
    : [];
  res.json({ smsNotifyNumbers: values });
});

app.patch('/api/admin/settings', requireAuth, requireAdmin, (req, res) => {
  const { smsNotifyNumbers } = req.body;
  if (!Array.isArray(smsNotifyNumbers)) {
    return res.status(400).json({ error: 'smsNotifyNumbers must be an array' });
  }
  const normalized = smsNotifyNumbers.map((n) => String(n).trim()).filter(Boolean).join(',');
  db.setSetting(SMS_NOTIFY_SETTING_KEY, normalized);
  res.json({ smsNotifyNumbers: normalized.split(',').filter(Boolean) });
});

app.post('/api/admin/alerts/sms', requireAuth, requireAdmin, async (req, res) => {
  const { message } = req.body;
  if (!message?.trim()) {
    return res.status(400).json({ error: 'Message text required' });
  }

  const configured = db.getSetting(SMS_NOTIFY_SETTING_KEY);
  const notifyNumbers = configured
    ? configured.split(',').map((n) => n.trim()).filter(Boolean)
    : null;

  try {
    const results = await sendSms(message.trim(), notifyNumbers);
    res.json({ results });
  } catch (err) {
    console.error('SMS send failed', err);
    res.status(500).json({ error: err.message || 'SMS send failed' });
  }
});

app.patch('/api/admin/users/:uid/role', requireAuth, requireAdmin, (req, res) => {
  const { role } = req.body;
  if (!['user', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Role must be user or admin' });
  }

  const user = db.updateUser(req.params.uid, { role });
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.get('/api/users', (_req, res) => {
  res.json(db.getUsers());
});

app.get('/api/users/:uid', (req, res) => {
  const user = db.getUser(req.params.uid);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.post('/api/users', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });

  let passwordHash = null;
  if (password) {
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    passwordHash = await bcrypt.hash(password, 10);
  }
  if (email && db.findUserByEmail(email)) {
    return res.status(409).json({ error: 'Email already registered' });
  }

  const user = db.createUser({ name: name.trim(), email: email?.trim() || null, passwordHash, preferences: {} });
  res.status(201).json(user);
});

app.put('/api/users/:uid', requireAuth, async (req, res) => {
  if (req.user.id !== req.params.uid) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const { name, email, password } = req.body;
  const updatePayload = {};
  if (name) updatePayload.name = name.trim();
  if (email) {
    const existing = db.findUserByEmail(email);
    if (existing && existing.id !== req.params.uid) {
      return res.status(409).json({ error: 'Email already registered' });
    }
    updatePayload.email = email.trim();
  }
  if (password) {
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    updatePayload.passwordHash = await bcrypt.hash(password, 10);
  }
  const user = db.updateUser(req.params.uid, updatePayload);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.delete('/api/users/:uid', requireAuth, (req, res) => {
  if (req.user.id !== req.params.uid) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  if (!db.deleteUser(req.params.uid)) {
    return res.status(404).json({ error: 'User not found' });
  }
  res.status(204).end();
});

app.patch('/api/users/:uid/preferences', requireAuth, (req, res) => {
  if (req.user.id !== req.params.uid) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const { preferences } = req.body;
  if (typeof preferences !== 'object') {
    return res.status(400).json({ error: 'preferences object required' });
  }
  const user = db.updateUserPreferences(req.params.uid, preferences);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.get('/api/categories', (_req, res) => {
  res.json(db.getCategories());
});

app.post('/api/categories', (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  res.status(201).json(db.createCategory(name.trim()));
});

app.get('/api/trailheads', (_req, res) => {
  // Return all public trails plus trails in groups the user is a member of
  // For now, return all trails (can be filtered on client)
  res.json(db.getTrailheads());
});

app.get('/api/trailheads/:tid', (req, res) => {
  const trail = db.getTrailhead(req.params.tid);
  if (!trail) return res.status(404).json({ error: 'Trail not found' });
  res.json(trail);
});

const BEACON_KINDS = new Set(['virtual', 'planned-physical', 'physical']);

// Normalizes optional per-waypoint beacon metadata; returns null when absent/invalid.
function sanitizeBeaconPlan(beacon) {
  if (!beacon || typeof beacon !== 'object') return null;
  const kind = BEACON_KINDS.has(beacon.kind) ? beacon.kind : 'virtual';
  const txPowerDbm = Number(beacon.txPowerDbm);
  const frequencyMhz = Number(beacon.frequencyMhz);
  return {
    kind,
    txPowerDbm: Number.isFinite(txPowerDbm) ? Math.max(-60, Math.min(40, txPowerDbm)) : 0,
    frequencyMhz: Number.isFinite(frequencyMhz) && frequencyMhz > 0 ? frequencyMhz : 433.92,
    deviceId: typeof beacon.deviceId === 'string' ? beacon.deviceId.slice(0, 64) : null,
  };
}

app.post('/api/trailheads', (req, res) => {
  const { name, difficulty, coords, endCoords, waypoints, route, categoryIds, groupIds, seedRun } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  if (!coords || coords.latitude == null || coords.longitude == null) {
    return res.status(400).json({ error: 'start coords required' });
  }
  if (!endCoords || endCoords.latitude == null || endCoords.longitude == null) {
    return res.status(400).json({ error: 'endCoords required' });
  }
  if (!Array.isArray(route) || !route.length) {
    return res.status(400).json({ error: 'route array required' });
  }
  if (waypoints != null && !Array.isArray(waypoints)) {
    return res.status(400).json({ error: 'waypoints must be an array when provided' });
  }

  const trail = db.createTrailhead({
    name: name.trim(),
    difficulty: difficulty?.trim() || 'Unknown',
    coords: { latitude: coords.latitude, longitude: coords.longitude },
    endCoords: endCoords ? { latitude: endCoords.latitude, longitude: endCoords.longitude } : null,
    waypoints: (Array.isArray(waypoints) ? waypoints : []).map((wp) => ({
      latitude: wp.latitude,
      longitude: wp.longitude,
      label: wp.label || null,
      beacon: sanitizeBeaconPlan(wp.beacon),
    })),
    route: route.map(pt => ({
      latitude: pt.latitude,
      longitude: pt.longitude,
      speed: pt.speed || 0,
      heading: pt.heading || 0,
      altitude: pt.altitude || 0,
      accuracy: pt.accuracy || 0,
      timestamp: pt.timestamp || Date.now(),
    })),
  });

  (Array.isArray(categoryIds) ? categoryIds : []).forEach(cid => {
    if (db.getCategories().some(c => c.id === cid)) db.addTrailCategory(trail.id, cid);
  });
  (Array.isArray(groupIds) ? groupIds : []).forEach(gid => {
    if (db.getGroups().some(g => g.id === gid)) db.addTrailGroup(trail.id, gid);
  });

  let seededRun = null;
  if (seedRun && typeof seedRun === 'object') {
    const seedUserId = seedRun.userId;
    const seedVehicleId = seedRun.vehicleId;
    const seedGroupId = seedRun.groupId || null;
    const seedUser = seedUserId ? db.getUser(seedUserId) : null;
    const seedVehicle = seedVehicleId ? db.getVehicle(seedVehicleId) : null;
    if (!seedUser || !seedVehicle) {
      return res.status(400).json({ error: 'seedRun userId and vehicleId must be valid' });
    }
    if (seedVehicle.userId !== seedUser.id) {
      return res.status(400).json({ error: 'seedRun vehicle must belong to seedRun user' });
    }
    if (seedGroupId && !db.getGroup(seedGroupId)) {
      return res.status(400).json({ error: 'seedRun groupId is invalid' });
    }
    let seedDistance = 0;
    let minSpeed = Infinity;
    let maxSpeed = -Infinity;
    for (let i = 1; i < trail.route.length; i++) seedDistance += haversine(trail.route[i - 1], trail.route[i]);
    trail.route.forEach((pt) => {
      const s = Number(pt.speed) || 0;
      if (s < minSpeed) minSpeed = s;
      if (s > maxSpeed) maxSpeed = s;
    });
    if (minSpeed === Infinity) minSpeed = 0;
    if (maxSpeed === -Infinity) maxSpeed = 0;
    const routeDuration = Math.max(
      1,
      Number(seedRun.duration) ||
        ((trail.route[trail.route.length - 1]?.timestamp || Date.now()) - (trail.route[0]?.timestamp || Date.now())) / 1000 ||
        1
    );
    const avgSpeed = seedDistance > 0 ? seedDistance / routeDuration : 0;

    seededRun = db.createRoute({
      trailId: trail.id,
      coords: trail.route,
      duration: routeDuration,
      avgSpeed,
      driftStatus: 'pass',
      maxDeviationM: 0,
      vehicleId: seedVehicleId,
      userId: seedUserId,
      groupId: seedGroupId,
      distance: seedDistance,
      minSpeed,
      maxSpeed,
    });
  }

  const createdTrail = db.getTrailhead(trail.id);
  res.status(201).json({ ...createdTrail, trail: createdTrail, seededRun });
});

app.get('/api/trailheads/:tid/categories', (req, res) => {
  res.json(db.getTrailCategories(req.params.tid));
});

app.post('/api/trailheads/:tid/categories', (req, res) => {
  const { categoryId } = req.body;
  if (!db.getTrailhead(req.params.tid)) return res.status(404).json({ error: 'Trail not found' });
  if (!db.getCategories().some(c => c.id === categoryId)) return res.status(404).json({ error: 'Category not found' });
  db.addTrailCategory(req.params.tid, categoryId);
  res.status(204).end();
});

app.delete('/api/trailheads/:tid/categories/:cid', (req, res) => {
  db.removeTrailCategory(req.params.tid, req.params.cid);
  res.status(204).end();
});

app.get('/api/trailheads/:tid/groups', (req, res) => {
  res.json(db.getTrailGroups(req.params.tid));
});

app.post('/api/trailheads/:tid/groups', (req, res) => {
  const { groupId } = req.body;
  if (!db.getTrailhead(req.params.tid)) return res.status(404).json({ error: 'Trail not found' });
  if (!db.getGroups().some(g => g.id === groupId)) return res.status(404).json({ error: 'Group not found' });
  db.addTrailGroup(req.params.tid, groupId);
  res.status(204).end();
});

app.delete('/api/trailheads/:tid/groups/:gid', (req, res) => {
  db.removeTrailGroup(req.params.tid, req.params.gid);
  res.status(204).end();
});

app.get('/api/groups', (_req, res) => {
  res.json(db.getGroups());
});

app.get('/api/groups/:gid', (req, res) => {
  const group = db.getGroup(req.params.gid);
  if (!group) return res.status(404).json({ error: 'Group not found' });
  res.json(group);
});

app.post('/api/groups', (req, res) => {
  const { name, isPrivate, categoryIds, userId } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });

  const normalizedPrivate =
    isPrivate === true ||
    isPrivate === 1 ||
    String(isPrivate).toLowerCase() === 'true' ||
    String(isPrivate) === '1';

  const created = db.createGroup({
    name: name.trim(),
    isPrivate: normalizedPrivate,
    categoryIds: Array.isArray(categoryIds) ? categoryIds : [],
  });

  if (userId && db.getUser(userId)) {
    db.addGroupUser(created.id, userId);
  }

  res.status(201).json(created);
});

app.get('/api/groups/:gid/users', (req, res) => {
  res.json(db.getGroupUsers(req.params.gid));
});

app.post('/api/groups/:gid/users', (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  if (!db.getGroup(req.params.gid)) return res.status(404).json({ error: 'Group not found' });
  if (!db.getUser(userId)) return res.status(404).json({ error: 'User not found' });
  db.addGroupUser(req.params.gid, userId);
  res.status(204).end();
});

app.delete('/api/groups/:gid/users/:uid', (req, res) => {
  db.removeGroupUser(req.params.gid, req.params.uid);
  res.status(204).end();
});

// Group Invitations
app.get('/api/groups/:gid/invitations', requireAuth, (req, res) => {
  const group = db.getGroup(req.params.gid);
  if (!group) return res.status(404).json({ error: 'Group not found' });
  const members = db.getGroupUsers(req.params.gid);
  if (!members.some(m => m.id === req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this group' });
  }
  res.json(db.getGroupInvitations(req.params.gid, 'pending'));
});

app.post('/api/groups/:gid/invitations', requireAuth, (req, res) => {
  const { toUserId } = req.body;
  if (!toUserId) return res.status(400).json({ error: 'toUserId required' });

  const group = db.getGroup(req.params.gid);
  if (!group) return res.status(404).json({ error: 'Group not found' });

  const members = db.getGroupUsers(req.params.gid);
  if (!members.some(m => m.id === req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this group' });
  }

  if (!db.getUser(toUserId)) return res.status(404).json({ error: 'User not found' });
  if (members.some(m => m.id === toUserId)) {
    return res.status(409).json({ error: 'User is already a member' });
  }

  try {
    const invite = db.createGroupInvitation(req.params.gid, req.user.id, toUserId);
    res.status(201).json(invite);
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(409).json({ error: 'Invitation already exists' });
    }
    throw err;
  }
});

app.get('/api/invitations', requireAuth, (req, res) => {
  const status = req.query.status || 'pending';
  res.json(db.getGroupInvitations(req.user.id, status));
});

app.post('/api/invitations/:invId/accept', requireAuth, (req, res) => {
  const invite = db.getGroupInvitation(req.params.invId);
  if (!invite) return res.status(404).json({ error: 'Invitation not found' });
  if (invite.toUserId !== req.user.id) {
    return res.status(403).json({ error: 'Not your invitation' });
  }
  if (db.acceptGroupInvitation(req.params.invId)) {
    res.json({ status: 'accepted' });
  } else {
    res.status(400).json({ error: 'Could not accept invitation' });
  }
});

app.post('/api/invitations/:invId/decline', requireAuth, (req, res) => {
  const invite = db.getGroupInvitation(req.params.invId);
  if (!invite) return res.status(404).json({ error: 'Invitation not found' });
  if (invite.toUserId !== req.user.id) {
    return res.status(403).json({ error: 'Not your invitation' });
  }
  if (db.declineGroupInvitation(req.params.invId)) {
    res.json({ status: 'declined' });
  } else {
    res.status(400).json({ error: 'Could not decline invitation' });
  }
});

app.delete('/api/invitations/:invId', requireAuth, (req, res) => {
  const invite = db.getGroupInvitation(req.params.invId);
  if (!invite) return res.status(404).json({ error: 'Invitation not found' });
  if (invite.fromUserId !== req.user.id && invite.toUserId !== req.user.id) {
    return res.status(403).json({ error: 'Not authorized' });
  }
  if (db.cancelGroupInvitation(req.params.invId)) {
    res.status(204).end();
  } else {
    res.status(400).json({ error: 'Could not cancel invitation' });
  }
});

app.get('/api/vehicles', (req, res) => {
  const vehicles = db.getVehicles({ userId: req.query.userId });
  const out = vehicles.map(v => {
    if (v.photoUrl && /^https?:\/\//i.test(v.photoUrl)) return v;
    const rel = normalizePhotoPathValue(v.photoPath);
    const absolute = rel ? absUrl(req, `/uploads/${rel}`) : null;
    return absolute ? { ...v, photoUrl: absolute } : v;
  });
  res.json(out);
});

app.post('/api/vehicles', requireAuth, (req, res) => {
  const { make, model, year, userId } = req.body;
  if (!make || !model || !year || !userId) return res.status(400).json({ error: 'make, model, year & userId required' });
  if (req.user.id !== userId) return res.status(403).json({ error: 'Cannot add vehicle for another user' });
  if (!db.getUser(userId)) return res.status(400).json({ error: `No user ${userId}` });
  const vehicle = db.createVehicle({ make, model, year, userId });
  res.status(201).json(vehicle);
});

app.delete('/api/vehicles/:vid', requireAuth, (req, res) => {
  const vehicle = db.getVehicle(req.params.vid);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  if (vehicle.userId !== req.user.id) return res.status(403).json({ error: 'Not your vehicle' });
  if (vehicle.photoPath) {
    try { fs.unlinkSync(path.resolve(UPLOAD_DIR, toPosix(vehicle.photoPath))); } catch {}
  }
  db.deleteVehicle(req.params.vid);
  res.status(204).end();
});

app.post('/api/vehicles/:vid/photo', requireAuth, upload.single('photo'), (req, res) => {
  const vehicle = db.getVehicle(req.params.vid);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  if (vehicle.userId !== req.user.id) return res.status(403).json({ error: 'Not your vehicle' });
  if (!req.file) return res.status(400).json({ error: 'Photo upload is required' });
  if (vehicle.photoPath) {
    try { fs.unlinkSync(path.resolve(UPLOAD_DIR, toPosix(vehicle.photoPath))); } catch {}
  }
  const relPath = `vehicles/${path.basename(req.file.filename)}`;
  const updated = db.updateVehiclePhotoPath(req.params.vid, relPath);
  res.json({ ...updated, photoUrl: absUrl(req, `/uploads/${relPath}`) });
});

app.post('/api/vehicles/:vid/photo-base64', requireAuth, (req, res) => {
  const vehicle = db.getVehicle(req.params.vid);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  if (vehicle.userId !== req.user.id) return res.status(403).json({ error: 'Not your vehicle' });

  const { photoBase64, mimeType } = req.body || {};
  if (!photoBase64 || typeof photoBase64 !== 'string') {
    return res.status(400).json({ error: 'photoBase64 is required' });
  }

  const normalizedMime = /^image\/(jpe?g|png|webp|heic)$/i.test(mimeType || '')
    ? String(mimeType).toLowerCase()
    : 'image/jpeg';
  const extByMime = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/heic': '.heic',
  };
  const ext = extByMime[normalizedMime] || '.jpg';

  let bytes;
  try {
    bytes = Buffer.from(photoBase64, 'base64');
  } catch {
    return res.status(400).json({ error: 'Invalid base64 image payload' });
  }
  if (!bytes || !bytes.length) {
    return res.status(400).json({ error: 'Decoded image payload is empty' });
  }
  if (bytes.length > 3 * 1024 * 1024) {
    return res.status(400).json({ error: 'Image exceeds 3MB upload limit' });
  }

  if (vehicle.photoPath) {
    try { fs.unlinkSync(path.resolve(UPLOAD_DIR, toPosix(vehicle.photoPath))); } catch {}
  }

  const fileName = `${req.params.vid}_${Date.now()}${ext}`;
  const relPath = `vehicles/${fileName}`;
  const absPath = path.resolve(VEHICLE_DIR, fileName);
  fs.writeFileSync(absPath, bytes);

  const updated = db.updateVehiclePhotoPath(req.params.vid, relPath);
  res.json({ ...updated, photoUrl: absUrl(req, `/uploads/${relPath}`) });
});

app.delete('/api/vehicles/:vid/photo', requireAuth, (req, res) => {
  const vehicle = db.getVehicle(req.params.vid);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  if (vehicle.userId !== req.user.id) return res.status(403).json({ error: 'Not your vehicle' });
  if (vehicle.photoPath) {
    try { fs.unlinkSync(path.resolve(UPLOAD_DIR, toPosix(vehicle.photoPath))); } catch {}
  }
  db.updateVehiclePhotoPath(req.params.vid, null);
  res.status(204).end();
});

app.get('/api/routes', (req, res) => {
  res.json(db.getRoutes({ userId: req.query.userId, trailId: req.query.trailId }));
});

app.get('/api/routes/certifications', (req, res) => {
  const routeIds = String(req.query.routeIds || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (routeIds.length === 0) return res.json({});
  res.json(db.getRouteCertifications(routeIds));
});

app.get('/api/routes/:rid/certification', (req, res) => {
  const cert = db.getRouteCertification(req.params.rid);
  if (!cert) return res.status(404).json({ error: 'Certification not found for route' });
  res.json(cert);
});

app.post('/api/routes/:rid/certification', requireAuth, (req, res) => {
  const route = db.getRoute(req.params.rid);
  if (!route) return res.status(404).json({ error: 'Route not found' });
  if (req.user.id !== route.userId && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Cannot certify a route you do not own' });
  }
  const {
    status,
    badge,
    detector,
    criteriaVersion,
    detectionRate,
    falseAlarmRate,
    missRate,
    firstDetectionLatencyS,
    availableFrames,
    unavailableFrames,
    reportPath,
    resultsPath,
    notes,
    assumptions,
    metadata,
    generatedAt,
  } = req.body || {};

  if (!CERTIFICATION_STATUSES.has(status)) {
    return res.status(400).json({ error: 'status must be one of pass, needs_review, fail' });
  }
  if (badge != null && typeof badge !== 'string') {
    return res.status(400).json({ error: 'badge must be a string when provided' });
  }
  if (assumptions != null && !Array.isArray(assumptions)) {
    return res.status(400).json({ error: 'assumptions must be an array when provided' });
  }

  const cert = db.upsertRouteCertification(req.params.rid, {
    status,
    badge,
    detector,
    criteriaVersion,
    detectionRate,
    falseAlarmRate,
    missRate,
    firstDetectionLatencyS,
    availableFrames,
    unavailableFrames,
    reportPath,
    resultsPath,
    notes,
    assumptions,
    metadata,
    generatedAt,
  });
  console.info(
    '[route-certification]',
    JSON.stringify({
      requestId: req.requestId,
      routeId: req.params.rid,
      userId: req.user.id,
      status: cert.status,
      badge: cert.badge,
      detector: cert.detector,
    })
  );
  res.status(201).json(cert);
});

app.get('/api/routes/signal-analyses', (req, res) => {
  const routeIds = String(req.query.routeIds || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (routeIds.length === 0) return res.json({});
  res.json(db.getRouteSignalAnalyses(routeIds));
});

app.get('/api/routes/:rid/signal-analysis', (req, res) => {
  const analysis = db.getRouteSignalAnalysis(req.params.rid);
  if (!analysis) return res.status(404).json({ error: 'Signal analysis not found for route' });
  res.json(analysis);
});

app.post('/api/routes/:rid/signal-analysis', requireAuth, (req, res) => {
  const route = db.getRoute(req.params.rid);
  if (!route) return res.status(404).json({ error: 'Route not found' });
  if (req.user.id !== route.userId && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Cannot write signal analysis for a route you do not own' });
  }

  const { status, waypointSummary, observations, rfSummary } = req.body || {};
  if (rfSummary != null && (typeof rfSummary !== 'object' || Array.isArray(rfSummary))) {
    return res.status(400).json({ error: 'rfSummary must be an object when provided' });
  }
  if (!SIGNAL_ANALYSIS_STATUSES.has(status)) {
    return res.status(400).json({ error: 'status must be one of pass, needs_review, fail' });
  }
  if (!waypointSummary || typeof waypointSummary !== 'object') {
    return res.status(400).json({ error: 'waypointSummary object is required' });
  }
  if (!Array.isArray(observations)) {
    return res.status(400).json({ error: 'observations array is required' });
  }
  if (observations.length > 2500) {
    return res.status(400).json({ error: 'observations exceeds max length (2500)' });
  }

  const analysis = db.upsertRouteSignalAnalysis(req.params.rid, {
    status,
    waypointSummary,
    observations,
    rfSummary: rfSummary || null,
  });
  console.info(
    '[route-signal-analysis]',
    JSON.stringify({
      requestId: req.requestId,
      routeId: req.params.rid,
      userId: req.user.id,
      status: analysis.status,
      observationCount: analysis.observations.length,
      waypointCoverageRate: analysis.waypointSummary?.coverageRate ?? null,
    })
  );
  res.status(201).json(analysis);
});

app.get('/api/routes/:rid/signal-certification-job', requireAuth, (req, res) => {
  const permission = ensureRouteCanBeAnalyzed(req.params.rid, req.user);
  if (!permission.ok) return res.status(permission.status).json({ error: permission.error });
  const latest = db.getLatestRouteAnalysisJob(req.params.rid);
  if (!latest) return res.status(404).json({ error: 'No analysis job found for route' });
  res.json(latest);
});

app.get('/api/routes/:rid/signal-certification-jobs', requireAuth, (req, res) => {
  const permission = ensureRouteCanBeAnalyzed(req.params.rid, req.user);
  if (!permission.ok) return res.status(permission.status).json({ error: permission.error });
  const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 10));
  res.json(db.listRouteAnalysisJobs(req.params.rid, limit));
});

app.post('/api/routes/:rid/signal-certification-jobs', requireAuth, async (req, res) => {
  const permission = ensureRouteCanBeAnalyzed(req.params.rid, req.user);
  if (!permission.ok) return res.status(permission.status).json({ error: permission.error });

  const active = db.getActiveRouteAnalysisJob(req.params.rid);
  if (active) {
    return res.status(202).json({
      ...active,
      accepted: false,
      message: 'An analysis job is already queued or running for this route',
    });
  }

  const created = db.createRouteAnalysisJob({
    routeId: req.params.rid,
    requestedByUserId: req.user.id,
    metadata: buildAnalysisRequestMetadata(req.params.rid, req.requestId),
  });
  if (TRAILSIGNAL_WORKER_ENABLED) {
    processRouteAnalysisQueue().catch((err) => {
      console.error('Route analysis queue error:', err);
    });
  }
  res.status(202).json({ ...created, accepted: true });
});

const rfLib = require('./rfTelemetry');

function loadOwnedRoute(req, res) {
  const route = db.getRoute(req.params.rid);
  if (!route) {
    res.status(404).json({ error: 'Route not found' });
    return null;
  }
  if (req.user.id !== route.userId && req.user.role !== 'admin') {
    res.status(403).json({ error: 'Only the run owner can modify its RF telemetry or checkpoints' });
    return null;
  }
  return route;
}

// Instrument API: GET returns samples (both sources, or ?source=simulated|measured; ?effective=1 prefers measured).
app.get('/api/routes/:rid/rf-telemetry', (req, res) => {
  if (!db.getRoute(req.params.rid)) return res.status(404).json({ error: 'Route not found' });
  const { source, effective } = req.query;
  if (source && !rfLib.SOURCES.includes(source)) return res.status(400).json({ error: 'source must be simulated or measured' });
  let samples = db.getRouteRfSamples(req.params.rid, { source });
  if (effective === '1' || effective === 'true') samples = rfLib.effectiveSamples(samples);
  const counts = {};
  samples.forEach((s) => { counts[s.source] = (counts[s.source] || 0) + 1; });
  res.json({ routeId: req.params.rid, alignment: 'gps-sample', counts, samples });
});

// Ingest samples from a real instrument (source=measured) or a simulator. Aligned by sampleIndex or timestamp.
app.post('/api/routes/:rid/rf-telemetry', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  const { source = 'measured', instrumentId, samples, replace } = req.body || {};
  if (!rfLib.SOURCES.includes(source)) return res.status(400).json({ error: 'source must be simulated or measured' });
  if (!Array.isArray(samples) || !samples.length || samples.length > 20000) {
    return res.status(400).json({ error: 'samples must be a non-empty array (max 20000)' });
  }
  if (source === 'measured' && !instrumentId) return res.status(400).json({ error: 'instrumentId is required for measured data' });
  const { samples: clean, errors } = rfLib.normalizeInstrumentSamples(samples, route.coords, source);
  if (errors.length) return res.status(400).json({ error: 'Invalid samples', details: errors.slice(0, 10) });
  const stored = db.replaceRouteRfSamples(route.id, source, clean, { instrumentId: instrumentId || null, replace: replace === true });
  if (!db.getRouteCheckpoints(route.id).length) db.generateRouteCheckpoints(route.id);
  res.status(201).json({ routeId: route.id, source, stored });
});

// Populate a run with simulated RF aligned to its GPS samples (profile: urban|rural|canyon; optional seed).
app.post('/api/routes/:rid/rf-telemetry/simulate', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  const { profile, seed } = req.body || {};
  if (profile != null && !rfLib.PROFILES[profile]) return res.status(400).json({ error: `profile must be one of ${Object.keys(rfLib.PROFILES).join(', ')}` });
  const stored = db.simulateRouteRf(route.id, { profile, seed: seed == null ? undefined : Number(seed) });
  if (!stored) return res.status(400).json({ error: 'Route has no GPS samples to align to' });
  res.status(201).json({ routeId: route.id, source: 'simulated', profile: profile || 'rural', stored });
});

app.get('/api/routes/:rid/checkpoints', (req, res) => {
  if (!db.getRoute(req.params.rid)) return res.status(404).json({ error: 'Route not found' });
  const checkpoints = rfLib.rollupCheckpoints(db.getRouteCheckpoints(req.params.rid), db.getRouteRfSamples(req.params.rid));
  res.json({ routeId: req.params.rid, defaultCount: rfLib.DEFAULT_CHECKPOINT_COUNT, checkpoints });
});

// Regenerate evenly spaced auto checkpoints (default 10); user-designated checkpoints are preserved.
app.post('/api/routes/:rid/checkpoints/generate', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  const count = req.body?.count == null ? rfLib.DEFAULT_CHECKPOINT_COUNT : Number(req.body.count);
  if (!Number.isInteger(count) || count < 1 || count > rfLib.MAX_CHECKPOINTS) {
    return res.status(400).json({ error: `count must be an integer 1..${rfLib.MAX_CHECKPOINTS}` });
  }
  db.generateRouteCheckpoints(route.id, count);
  res.status(201).json({ routeId: route.id, checkpoints: rfLib.rollupCheckpoints(db.getRouteCheckpoints(route.id), db.getRouteRfSamples(route.id)) });
});

// Designate a custom checkpoint at a recorded GPS sample.
app.post('/api/routes/:rid/checkpoints', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  const { sampleIndex, label, note } = req.body || {};
  const idx = Number(sampleIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= route.coords.length) {
    return res.status(400).json({ error: `sampleIndex must be an integer 0..${route.coords.length - 1}` });
  }
  if (typeof label !== 'string' || !label.trim()) return res.status(400).json({ error: 'label required' });
  let distanceM = 0;
  for (let i = 1; i <= idx; i++) distanceM += haversine(route.coords[i - 1], route.coords[i]);
  const t0 = route.coords[0]?.timestamp;
  const ti = route.coords[idx]?.timestamp;
  const elapsedS = Number.isFinite(Number(t0)) && Number.isFinite(Number(ti))
    ? (ti - t0) / 1000
    : route.coords.length > 1 ? route.duration * (idx / (route.coords.length - 1)) : 0;
  const created = db.addRouteCheckpoint(route.id, {
    kind: 'user', label: label.trim().slice(0, 60), note: typeof note === 'string' ? note.slice(0, 300) : null,
    sampleIndex: idx, latitude: route.coords[idx].latitude, longitude: route.coords[idx].longitude,
    distanceM: Math.round(distanceM), elapsedS: Math.round(elapsedS * 10) / 10,
  });
  res.status(201).json(created);
});

app.patch('/api/routes/:rid/checkpoints/:cid', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  const { label, note } = req.body || {};
  if (label !== undefined && (typeof label !== 'string' || !label.trim())) return res.status(400).json({ error: 'label must be a non-empty string' });
  if (note != null && typeof note !== 'string') return res.status(400).json({ error: 'note must be a string' });
  const updated = db.updateRouteCheckpoint(route.id, req.params.cid, {
    label: label === undefined ? undefined : label.trim().slice(0, 60),
    note: note === undefined ? undefined : note === null ? null : note.slice(0, 300),
  });
  if (!updated) return res.status(404).json({ error: 'Checkpoint not found' });
  res.json(updated);
});

app.delete('/api/routes/:rid/checkpoints/:cid', requireAuth, (req, res) => {
  const route = loadOwnedRoute(req, res);
  if (!route) return;
  if (!db.deleteRouteCheckpoint(route.id, req.params.cid)) return res.status(404).json({ error: 'Checkpoint not found' });
  res.status(204).end();
});

app.post('/api/routes', requireAuth, (req, res) => {
  const { trailId, name, coords, duration, avgSpeed, vehicleId, groupId, userId, driftStatus, maxDeviationM } = req.body;
  if (!trailId || !Array.isArray(coords) || !coords.length || duration == null || !vehicleId || !userId) {
    return res.status(400).json({ error: 'trailId, coords (non-empty), duration, vehicleId & userId required' });
  }
  if (name != null && typeof name !== 'string') {
    return res.status(400).json({ error: 'name must be a string when provided' });
  }
  if (req.user.id !== userId) return res.status(403).json({ error: 'Cannot create route for another user' });
  if (!db.getTrailhead(trailId)) return res.status(404).json({ error: 'Unknown trailId' });
  const vehicle = db.getVehicle(vehicleId);
  if (!vehicle) return res.status(404).json({ error: 'Unknown vehicleId' });
  if (vehicle.userId !== userId) return res.status(403).json({ error: 'Vehicle does not belong to user' });
  if (!db.getUser(userId)) return res.status(404).json({ error: 'Unknown userId' });
  if (groupId && !db.getGroup(groupId)) return res.status(404).json({ error: 'Unknown groupId' });
  if (driftStatus != null && !['pass', 'fail'].includes(driftStatus)) {
    return res.status(400).json({ error: 'driftStatus must be pass or fail when provided' });
  }
  if (maxDeviationM != null && !Number.isFinite(Number(maxDeviationM))) {
    return res.status(400).json({ error: 'maxDeviationM must be a finite number when provided' });
  }

  let distance = 0;
  let minSpeed = Infinity;
  let maxSpeed = -Infinity;
  for (let i = 1; i < coords.length; i++) distance += haversine(coords[i-1], coords[i]);
  coords.forEach(pt => {
    const s = pt.speed || 0;
    if (s < minSpeed) minSpeed = s;
    if (s > maxSpeed) maxSpeed = s;
  });
  if (minSpeed === Infinity) minSpeed = 0;
  if (maxSpeed === -Infinity) maxSpeed = 0;

  const run = db.createRoute({
    trailId,
    name: name?.trim() || null,
    coords,
    duration,
    avgSpeed: avgSpeed || 0,
    driftStatus: driftStatus || 'pass',
    maxDeviationM: maxDeviationM == null ? 0 : Number(maxDeviationM),
    vehicleId,
    userId,
    groupId: groupId || null,
    distance,
    minSpeed,
    maxSpeed,
  });
  db.generateRouteCheckpoints(run.id);
  if (process.env.RF_AUTO_SIMULATE !== 'false') db.simulateRouteRf(run.id);
  if (TRAILSIGNAL_AUTO_QUEUE && TRAILSIGNAL_WORKER_ENABLED) {
    const createdJob = db.createRouteAnalysisJob({
      routeId: run.id,
      requestedByUserId: userId,
      metadata: buildAnalysisRequestMetadata(run.id, req.requestId, { autoQueued: true }),
    });
    processRouteAnalysisQueue().catch((err) => {
      console.error('Auto route analysis queue error:', err);
      db.failRouteAnalysisJob(createdJob.id, err?.message || 'Auto analysis queue failure');
    });
  }
  res.status(201).json(run);
});

app.get('/api/leaderboard/:tid', (req, res) => {
  res.json(db.getLeaderboard(req.params.tid));
});

app.post('/api/alerts/sms', requireAuth, async (req, res) => {
  const { message } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: 'Message required' });
  if (!isTwilioConfigured()) return res.status(503).json({ error: 'SMS provider is not configured' });
  try {
    const result = await sendSms(message.trim());
    res.json({ success: true, result });
  } catch (err) {
    console.error('SMS alert failed:', err?.message || err);
    res.status(500).json({ error: 'Failed to send SMS alert' });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.message });
  }
  if (err.message === 'Only image files are allowed') {
    return res.status(400).json({ error: err.message });
  }
  console.error('Server error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`API listening on http://localhost:${PORT}`);
    try {
      const r = db.backfillRouteRf();
      if (r.enriched || r.checkpointed) console.log(`RF backfill: ${r.enriched} runs enriched with simulated RF, ${r.checkpointed} checkpointed`);
    } catch (err) {
      console.error('RF backfill failed:', err);
    }
    if (TRAILSIGNAL_WORKER_ENABLED) {
      processRouteAnalysisQueue().catch((err) => {
        console.error('Startup route analysis queue error:', err);
      });
    }
  });
}

module.exports = app;
