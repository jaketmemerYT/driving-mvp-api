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

  const vehicle = db.createVehicle({
    make: 'Test',
    model: 'Car',
    year: 2024,
    userId: normal.id,
  });
  const route = db.createRoute({
    trailId: 't1',
    name: 'River Bend Loop - Run #1',
    coords: [
      { latitude: 45.41, longitude: -122.82, speed: 2.1 },
      { latitude: 45.42, longitude: -122.83, speed: 2.4 },
    ],
    duration: 42,
    avgSpeed: 2.25,
    vehicleId: vehicle.id,
    userId: normal.id,
    groupId: 'g_all',
    distance: 100,
    minSpeed: 2.1,
    maxSpeed: 2.4,
  });
  assert.strictEqual(route.name, 'River Bend Loop - Run #1', 'Route name should persist');

  db.createRoute({
    trailId: 't1',
    name: 'River Bend Loop - Run #2',
    coords: [
      { latitude: 45.41, longitude: -122.82, speed: 2.1 },
      { latitude: 45.415, longitude: -122.825, speed: 2.4 },
    ],
    duration: 30,
    avgSpeed: 3,
    vehicleId: vehicle.id,
    userId: normal.id,
    groupId: 'g_all',
    distance: 100,
    minSpeed: 2.1,
    maxSpeed: 2.4,
    driftStatus: 'fail',
    maxDeviationM: 180,
  });
  const leaderboard = db.getLeaderboard('t1', 10);
  assert.ok(
    leaderboard.every((entry) => entry.driftStatus !== 'fail'),
    'Leaderboard should exclude failed drift runs'
  );

  const cert = db.upsertRouteCertification(route.id, {
    status: 'pass',
    badge: 'RF Certified',
    detector: 'tone-smooth',
    criteriaVersion: 'trailsignal.cert.v1',
    detectionRate: 0.9,
    falseAlarmRate: 0.1,
    missRate: 0.1,
    availableFrames: 22,
    unavailableFrames: 2,
    assumptions: ['timing estimated'],
    metadata: { source: 'test' },
    generatedAt: new Date().toISOString(),
  });
  assert.strictEqual(cert.routeId, route.id, 'Certification should be linked to the route');
  assert.strictEqual(cert.status, 'pass', 'Certification status should persist');

  const byRouteIds = db.getRouteCertifications([route.id]);
  assert.ok(byRouteIds[route.id], 'Batch certification lookup should include saved route');
  assert.strictEqual(byRouteIds[route.id].badge, 'RF Certified', 'Batch lookup should include badge');

  const signal = db.upsertRouteSignalAnalysis(route.id, {
    status: 'pass',
    waypointSummary: {
      totalWaypoints: 4,
      reachedWaypoints: 4,
      missedWaypoints: 0,
      coverageRate: 1,
    },
    observations: [
      { index: 0, latitude: 45.41, longitude: -122.82, gpsAccuracyM: 6, signalScore: 0.8 },
      { index: 1, latitude: 45.42, longitude: -122.83, gpsAccuracyM: 8, signalScore: 0.7 },
    ],
  });
  assert.strictEqual(signal.status, 'pass', 'Signal analysis status should persist');
  assert.strictEqual(signal.observations.length, 2, 'Signal observations should persist');

  const signalBatch = db.getRouteSignalAnalyses([route.id]);
  assert.ok(signalBatch[route.id], 'Batch signal lookup should include saved route');
  assert.strictEqual(signalBatch[route.id].waypointSummary.totalWaypoints, 4, 'Signal summary should persist');
  const queuedJob = db.createRouteAnalysisJob({
    routeId: route.id,
    requestedByUserId: normal.id,
    metadata: { source: 'db-test' },
  });
  assert.strictEqual(queuedJob.status, 'queued', 'Route analysis job should start in queued status');
  db.markRouteAnalysisJobRunning(queuedJob.id);
  const runningJob = db.getRouteAnalysisJob(queuedJob.id);
  assert.strictEqual(runningJob.status, 'running', 'Route analysis job should transition to running');
  db.completeRouteAnalysisJob(queuedJob.id, {
    reportPath: '/uploads/reports/trailsignal/r1/j1/report.html',
    resultsPath: '/uploads/reports/trailsignal/r1/j1/results.json',
    reportUrl: '/uploads/reports/trailsignal/r1/j1/report.html',
  });
  const completedJob = db.getRouteAnalysisJob(queuedJob.id);
  assert.strictEqual(completedJob.status, 'completed', 'Route analysis job should transition to completed');
  assert.ok(completedJob.reportUrl, 'Route analysis job should persist report URL');

  console.log('All tests passed.');
  process.exit(0);
})().catch((error) => {
  console.error('Test failure:', error);
  process.exit(1);
});
