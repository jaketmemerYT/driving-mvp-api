const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DB_FILE = ':memory:';
process.env.SKIP_LEGACY_IMPORT = 'true';
process.env.JWT_SECRET = 'runtime-api-test-secret';
process.env.TRAILSIGNAL_WORKER_ENABLED = 'false';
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
    const routeCreate = await requestJson(baseUrl, '/api/routes', {
      method: 'POST',
      token,
      body: {
        trailId: 't1',
        name: 'River Bend Loop - Run #1',
        coords: [
          { latitude: 45.411, longitude: -122.824, speed: 2.1, timestamp: Date.now() - 1000 },
          { latitude: 45.412, longitude: -122.825, speed: 2.4, timestamp: Date.now() },
        ],
        duration: 80,
        avgSpeed: 2.25,
        vehicleId,
        userId,
        groupId: 'g_all',
      },
    });
    assert.strictEqual(routeCreate.response.status, 201, 'POST /api/routes should return 201');
    const routeId = routeCreate.data.id;
    assert.strictEqual(routeCreate.data.name, 'River Bend Loop - Run #1', 'Route name should persist');

    const failedRouteCreate = await requestJson(baseUrl, '/api/routes', {
      method: 'POST',
      token,
      body: {
        trailId: 't1',
        name: 'River Bend Loop - Run #2',
        coords: [
          { latitude: 45.411, longitude: -122.824, speed: 2.1, timestamp: Date.now() - 2000 },
          { latitude: 45.412, longitude: -122.825, speed: 2.4, timestamp: Date.now() - 1000 },
        ],
        duration: 70,
        avgSpeed: 2.3,
        vehicleId,
        userId,
        groupId: 'g_all',
        driftStatus: 'fail',
        maxDeviationM: 220,
      },
    });
    assert.strictEqual(failedRouteCreate.response.status, 201, 'POST /api/routes should allow failed routes');

    const certCreate = await requestJson(baseUrl, `/api/routes/${routeId}/certification`, {
      method: 'POST',
      token,
      body: {
        status: 'pass',
        badge: 'RF Certified',
        detector: 'tone-smooth',
        criteriaVersion: 'trailsignal.cert.v1',
        detectionRate: 0.95,
        falseAlarmRate: 0.05,
        missRate: 0.05,
        firstDetectionLatencyS: 1.2,
        availableFrames: 30,
        unavailableFrames: 1,
        assumptions: ['synthetic scenario'],
        metadata: { source: 'runtime-test' },
      },
    });
    assert.strictEqual(certCreate.response.status, 201, 'POST /api/routes/:id/certification should return 201');

    const certGet = await requestJson(baseUrl, `/api/routes/${routeId}/certification`);
    assert.strictEqual(certGet.response.status, 200, 'GET /api/routes/:id/certification should return 200');
    assert.strictEqual(certGet.data.status, 'pass', 'Route certification status should persist');

    const certBatch = await requestJson(
      baseUrl,
      `/api/routes/certifications?routeIds=${encodeURIComponent(routeId)}`
    );
    assert.strictEqual(certBatch.response.status, 200, 'GET /api/routes/certifications should return 200');
    assert.ok(certBatch.data?.[routeId], 'Batch route certifications should include saved certification');

    const signalCreate = await requestJson(baseUrl, `/api/routes/${routeId}/signal-analysis`, {
      method: 'POST',
      token,
      body: {
        status: 'pass',
        waypointSummary: {
          totalWaypoints: 3,
          reachedWaypoints: 3,
          missedWaypoints: 0,
          coverageRate: 1,
        },
        observations: [
          { index: 0, latitude: 45.411, longitude: -122.824, gpsAccuracyM: 6, signalScore: 0.81, networkType: 'cellular', linkLatencyMs: 48 },
          { index: 1, latitude: 45.412, longitude: -122.825, gpsAccuracyM: 8, signalScore: 0.73, networkType: 'cellular', linkLatencyMs: 61 },
        ],
        rfSummary: {
          schema: 'trailsignal.rf-summary.v1',
          sampleCount: 2,
          link: { availability: 1, latencyP95Ms: 61 },
          beacon: { meanRssiDbm: -78.2, source: 'modeled' },
        },
      },
    });
    assert.strictEqual(signalCreate.response.status, 201, 'POST /api/routes/:id/signal-analysis should return 201');
    assert.strictEqual(signalCreate.data.rfSummary?.link?.latencyP95Ms, 61, 'rfSummary should round-trip on create');

    const signalGet = await requestJson(baseUrl, `/api/routes/${routeId}/signal-analysis`);
    assert.strictEqual(signalGet.response.status, 200, 'GET /api/routes/:id/signal-analysis should return 200');
    assert.strictEqual(signalGet.data.status, 'pass', 'Signal analysis status should persist');
    assert.strictEqual(signalGet.data.rfSummary?.beacon?.source, 'modeled', 'rfSummary should persist');

    const signalBatch = await requestJson(
      baseUrl,
      `/api/routes/signal-analyses?routeIds=${encodeURIComponent(routeId)}`
    );
    assert.strictEqual(signalBatch.response.status, 200, 'GET /api/routes/signal-analyses should return 200');
    assert.ok(signalBatch.data?.[routeId], 'Batch signal analyses should include saved analysis');

    // RF telemetry + checkpoints
    const rfAuto = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry`);
    assert.strictEqual(rfAuto.data.counts.simulated, 2, 'New runs get simulated RF aligned to GPS samples');
    assert.ok(!rfAuto.data.counts.measured, 'No measured data until an instrument posts it');
    const cps = await requestJson(baseUrl, `/api/routes/${routeId}/checkpoints`);
    assert.strictEqual(cps.data.checkpoints.length, 10, 'Default is ten checkpoints');
    assert.strictEqual(cps.data.checkpoints[9].label, 'Finish');
    assert.ok(cps.data.checkpoints[0].rf.sources.includes('simulated'));

    const noAuth = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry/simulate`, { method: 'POST', body: {} });
    assert.strictEqual(noAuth.response.status, 401, 'Simulation requires auth');
    const sim = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry/simulate`, { method: 'POST', token, body: { profile: 'canyon', seed: 7 } });
    assert.strictEqual(sim.response.status, 201, 'Simulate endpoint returns 201');
    const badMeasured = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry`, { method: 'POST', token, body: { source: 'measured', samples: [{ sampleIndex: 0 }] } });
    assert.strictEqual(badMeasured.response.status, 400, 'Measured data requires instrumentId');
    const measured = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry`, {
      method: 'POST', token,
      body: { source: 'measured', instrumentId: 'rtl-sdr-01', samples: [{ sampleIndex: 1, cellularRssiDbm: -71, linkLatencyMs: 40 }] },
    });
    assert.strictEqual(measured.response.status, 201, 'Measured ingest returns 201');
    const eff = await requestJson(baseUrl, `/api/routes/${routeId}/rf-telemetry?effective=1`);
    assert.strictEqual(eff.data.samples.find((s) => s.sampleIndex === 1).source, 'measured', 'Measured wins in effective view');
    assert.strictEqual(eff.data.samples.find((s) => s.sampleIndex === 0).source, 'simulated', 'Simulated fills gaps');
    const regen = await requestJson(baseUrl, `/api/routes/${routeId}/checkpoints/generate`, { method: 'POST', token, body: { count: 4 } });
    assert.strictEqual(regen.data.checkpoints.length, 4, 'Checkpoint count is configurable');
    const custom = await requestJson(baseUrl, `/api/routes/${routeId}/checkpoints`, { method: 'POST', token, body: { sampleIndex: 1, label: 'Creek crossing' } });
    assert.strictEqual(custom.response.status, 201, 'User checkpoint can be designated');
    const renamed = await requestJson(baseUrl, `/api/routes/${routeId}/checkpoints/${custom.data.id}`, { method: 'PATCH', token, body: { note: 'Great view' } });
    assert.strictEqual(renamed.data.note, 'Great view');
    const del = await requestJson(baseUrl, `/api/routes/${routeId}/checkpoints/${custom.data.id}`, { method: 'DELETE', token });
    assert.strictEqual(del.response.status, 204);
    const queuedJob = await requestJson(baseUrl, `/api/routes/${routeId}/signal-certification-jobs`, {
      method: 'POST',
      token,
      body: {},
    });
    assert.strictEqual(queuedJob.response.status, 202, 'POST /api/routes/:id/signal-certification-jobs should return 202');
    assert.strictEqual(queuedJob.data.status, 'queued', 'Queued analysis job should be queued when worker disabled');

    const latestJob = await requestJson(baseUrl, `/api/routes/${routeId}/signal-certification-job`, {
      token,
    });
    assert.strictEqual(latestJob.response.status, 200, 'GET /api/routes/:id/signal-certification-job should return 200');
    assert.strictEqual(latestJob.data.id, queuedJob.data.id, 'Latest analysis job should match queued job');

    const leaderboard = await requestJson(baseUrl, '/api/leaderboard/t1');
    assert.strictEqual(leaderboard.response.status, 200, 'GET /api/leaderboard/:tid should return 200');
    assert.ok(
      Array.isArray(leaderboard.data) && leaderboard.data.every((run) => run.driftStatus !== 'fail'),
      'Leaderboard should exclude failed runs'
    );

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
