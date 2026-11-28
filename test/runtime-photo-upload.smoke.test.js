const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DB_FILE = ':memory:';
process.env.SKIP_LEGACY_IMPORT = 'true';
process.env.JWT_SECRET = 'runtime-photo-test-secret';
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'driving-mvp-api-photo-'));
process.env.UPLOAD_DIR = uploadDir;

const app = require('../server');

function uniqueId() {
  return crypto.randomBytes(4).toString('hex');
}

function pickImageFixtureBytes(id) {
  const fixtureDir = path.join(__dirname, '..', 'uploads', 'vehicles');
  if (fs.existsSync(fixtureDir)) {
    const candidates = fs
      .readdirSync(fixtureDir)
      .filter((name) => /\.(jpe?g|png|webp|heic)$/i.test(name));
    if (candidates.length > 0) {
      const chosen = path.join(fixtureDir, candidates[0]);
      return {
        bytes: fs.readFileSync(chosen),
        mimeType: /\.png$/i.test(chosen) ? 'image/png' : 'image/jpeg',
        source: chosen,
      };
    }
  }

  const tmp = path.join(os.tmpdir(), `runtime-photo-${id}.png`);
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO8M2ioAAAAASUVORK5CYII=',
    'base64'
  );
  fs.writeFileSync(tmp, tinyPng);
  return {
    bytes: tinyPng,
    mimeType: 'image/png',
    source: tmp,
    temp: true,
  };
}

async function requestJson(baseUrl, route, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  return { response, data };
}

(async () => {
  let server;
  let fixture;
  try {
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const id = uniqueId();
    const email = `photo_${id}@test.local`;

    const register = await requestJson(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: `Photo ${id}`, email, password: 'photo123' },
    });
    assert.strictEqual(register.response.status, 201, 'register should return 201');

    const token = register.data.token;
    const userId = register.data.user.id;

    const vehicle = await requestJson(baseUrl, '/api/vehicles', {
      method: 'POST',
      token,
      body: { make: 'Toyota', model: 'Supra', year: 2020, userId },
    });
    assert.strictEqual(vehicle.response.status, 201, 'vehicle create should return 201');

    fixture = pickImageFixtureBytes(id);
    const upload = await requestJson(baseUrl, `/api/vehicles/${vehicle.data.id}/photo-base64`, {
      method: 'POST',
      token,
      body: {
        photoBase64: fixture.bytes.toString('base64'),
        mimeType: fixture.mimeType,
      },
    });

    assert.strictEqual(upload.response.status, 200, 'photo-base64 upload should return 200');
    assert.ok(upload.data?.photoUrl, 'photo-base64 upload should return photoUrl');

    const vehicles = await requestJson(baseUrl, `/api/vehicles?userId=${encodeURIComponent(userId)}`);
    assert.strictEqual(vehicles.response.status, 200, 'vehicle list should return 200');
    const updated = vehicles.data.find((v) => v.id === vehicle.data.id);
    assert.ok(updated, 'created vehicle should exist in list');
    assert.ok(updated.photoUrl, 'vehicle list should include photoUrl after upload');

    console.log('Runtime photo upload smoke test passed.');
    process.exit(0);
  } catch (err) {
    console.error('Runtime photo upload smoke test failed:', err);
    process.exit(1);
  } finally {
    try {
      if (fixture?.temp && fixture?.source && fs.existsSync(fixture.source)) {
        fs.unlinkSync(fixture.source);
      }
    } catch {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
})();
