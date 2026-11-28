const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DB_FILE = ':memory:';
process.env.SKIP_LEGACY_IMPORT = 'true';
process.env.JWT_SECRET = 'runtime-api-test-secret';
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'driving-mvp-api-runtime-'));
process.env.UPLOAD_DIR = uploadDir;

const app = require('../server');

function uniqueId() {
  return crypto.randomBytes(4).toString('hex');
}

async function requestJson(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${baseUrl}${path}`, {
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
  try {
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const suffix = uniqueId();
    const email = `runtime_${suffix}@test.local`;
    const password = 'runtime123';

    const health = await requestJson(baseUrl, '/api/health');
    assert.strictEqual(health.response.status, 200, 'GET /api/health should return 200');
    assert.strictEqual(health.data.status, 'ok', 'GET /api/health should return status=ok');

    const register = await requestJson(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: `Runtime ${suffix}`, email, password },
    });
    assert.strictEqual(register.response.status, 201, 'POST /api/auth/register should return 201');
    assert.ok(register.data.token, 'Register should return a token');
    assert.ok(register.data.user?.id, 'Register should return a user');

    const token = register.data.token;
    const userId = register.data.user.id;

    const me = await requestJson(baseUrl, '/api/auth/me', { token });
    assert.strictEqual(me.response.status, 200, 'GET /api/auth/me should return 200 with valid token');
    assert.strictEqual(me.data.id, userId, 'GET /api/auth/me should return matching user');

    const users = await requestJson(baseUrl, '/api/users');
    assert.strictEqual(users.response.status, 200, 'GET /api/users should return 200');
    assert.ok(Array.isArray(users.data), 'GET /api/users should return array');

    const invitedUser = await requestJson(baseUrl, '/api/users', {
      method: 'POST',
      body: { name: `Invitee ${suffix}`, email: `invitee_${suffix}@test.local` },
    });
    assert.strictEqual(invitedUser.response.status, 201, 'POST /api/users should return 201 for invite target');

    const createdGroup = await requestJson(baseUrl, '/api/groups', {
      method: 'POST',
      body: {
        name: `Runtime Group ${suffix}`,
        isPrivate: true,
        categoryIds: [],
        userId,
      },
    });
    assert.strictEqual(createdGroup.response.status, 201, 'POST /api/groups should return 201');
    assert.strictEqual(createdGroup.data.isPrivate, true, 'Created group should preserve private flag');

    const groupId = createdGroup.data.id;
    const loadedGroup = await requestJson(baseUrl, `/api/groups/${groupId}`);
    assert.strictEqual(loadedGroup.response.status, 200, 'GET /api/groups/:id should return 200');
    assert.strictEqual(loadedGroup.data.id, groupId, 'GET /api/groups/:id should return created group');

    const groupUsers = await requestJson(baseUrl, `/api/groups/${groupId}/users`);
    assert.strictEqual(groupUsers.response.status, 200, 'GET /api/groups/:id/users should return 200');
    assert.ok(
      groupUsers.data.some((u) => u.id === userId),
      'Group creator should be auto-added as a member'
    );

    const invite = await requestJson(baseUrl, `/api/groups/${groupId}/invitations`, {
      method: 'POST',
      token,
      body: { toUserId: invitedUser.data.id },
    });
    assert.strictEqual(invite.response.status, 201, 'POST /api/groups/:id/invitations should return 201');

    const pendingInvites = await requestJson(baseUrl, `/api/groups/${groupId}/invitations`, {
      token,
    });
    assert.strictEqual(pendingInvites.response.status, 200, 'GET /api/groups/:id/invitations should return 200');
    assert.ok(Array.isArray(pendingInvites.data), 'Invitations endpoint should return array');

    const createdVehicle = await requestJson(baseUrl, '/api/vehicles', {
      method: 'POST',
      token,
      body: { make: 'Toyota', model: 'Supra', year: 2020, userId },
    });
    assert.strictEqual(createdVehicle.response.status, 201, 'POST /api/vehicles should return 201');
    assert.ok(createdVehicle.data?.id, 'POST /api/vehicles should return created vehicle');

    const vehicleId = createdVehicle.data.id;

    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO8M2ioAAAAASUVORK5CYII=';
    const uploadedBase64Photo = await requestJson(baseUrl, `/api/vehicles/${vehicleId}/photo-base64`, {
      method: 'POST',
      token,
      body: { photoBase64: tinyPngBase64, mimeType: 'image/png' },
    });
    assert.strictEqual(
      uploadedBase64Photo.response.status,
      200,
      'POST /api/vehicles/:id/photo-base64 should return 200'
    );
    assert.ok(
      uploadedBase64Photo.data?.photoUrl,
      'POST /api/vehicles/:id/photo-base64 should return photoUrl'
    );
    const vehicleList = await requestJson(baseUrl, `/api/vehicles?userId=${encodeURIComponent(userId)}`);
    assert.strictEqual(vehicleList.response.status, 200, 'GET /api/vehicles should return 200');
    assert.ok(
      vehicleList.data.some((v) => v.id === vehicleId),
      'GET /api/vehicles should include created vehicle'
    );

    const deletedVehicle = await requestJson(baseUrl, `/api/vehicles/${vehicleId}`, {
      method: 'DELETE',
      token,
    });
    assert.strictEqual(deletedVehicle.response.status, 204, 'DELETE /api/vehicles/:id should return 204');

    const deletedUser = await requestJson(baseUrl, `/api/users/${userId}`, {
      method: 'DELETE',
      token,
    });
    assert.strictEqual(deletedUser.response.status, 204, 'DELETE /api/users/:id should return 204');

    console.log('Runtime API smoke test passed.');
    process.exit(0);
  } catch (error) {
    console.error('Runtime API smoke test failed:', error);
    process.exit(1);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
})();
