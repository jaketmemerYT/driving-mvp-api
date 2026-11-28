#!/usr/bin/env node
/**
 * Database seeding script for Driving MVP
 * Creates developer profiles and demo profiles with vehicles and preferences
 *
 * Usage: node seed.js
 */
const bcrypt = require('bcryptjs');
const db = require('./db');

// Primary developer credentials
const DEV_PROFILES = [
  {
    name: 'Dev User 1',
    email: 'dev1@driving-mvp.test',
    password: 'DevPass123!',
    phone: '+1-555-0101',
    preferences: {
      liveRouteColor: 'blue',
      officialRouteColor: 'black',
      warningColor1: 'orange',
      warningColor2: 'red',
      warningThreshold1: 50,
      warningThreshold2: 75,
    },
  },
  {
    name: 'Dev User 2',
    email: 'dev2@driving-mvp.test',
    password: 'DevPass123!',
    phone: '+1-555-0102',
    preferences: {
      liveRouteColor: 'purple',
      officialRouteColor: 'navy',
      warningColor1: 'orange',
      warningColor2: 'red',
      warningThreshold1: 45,
      warningThreshold2: 70,
    },
  },
];

// Demo profile names with patterns
const DEMO_NAMES = [
  'Alex Runner',
  'Jordan Walker',
  'Casey Driver',
  'Morgan Rider',
  'Quinn Navigator',
];

// Vehicle makes/models for diversity
const VEHICLES = [
  { make: 'Toyota', model: 'Camry', year: 2022 },
  { make: 'Honda', model: 'Civic', year: 2021 },
  { make: 'Ford', model: 'Mustang', year: 2023 },
  { make: 'Tesla', model: 'Model 3', year: 2022 },
  { make: 'Chevrolet', model: 'Silverado', year: 2020 },
];

// Color preference sets for variety
const COLOR_PREFERENCE_SETS = [
  {
    liveRouteColor: 'blue',
    officialRouteColor: 'black',
    warningColor1: 'orange',
    warningColor2: 'red',
    warningThreshold1: 50,
    warningThreshold2: 75,
  },
  {
    liveRouteColor: 'green',
    officialRouteColor: 'navy',
    warningColor1: 'orange',
    warningColor2: 'red',
    warningThreshold1: 55,
    warningThreshold2: 80,
  },
  {
    liveRouteColor: 'purple',
    officialRouteColor: 'black',
    warningColor1: 'yellow',
    warningColor2: 'red',
    warningThreshold1: 40,
    warningThreshold2: 70,
  },
  {
    liveRouteColor: 'teal',
    officialRouteColor: 'gray',
    warningColor1: 'orange',
    warningColor2: 'magenta',
    warningThreshold1: 50,
    warningThreshold2: 75,
  },
];

async function seedDatabase() {
  console.log('🌱 Starting database seeding...\n');

  try {
    // Ensure schema exists
    db.ensureSchema();

    // Check if dev profiles already exist
    const existingUsers = db.getUsers();
    if (existingUsers.length > 0) {
      console.log(`⚠️  Database already has ${existingUsers.length} user(s). Skipping seeding.\n`);
      console.log('Existing users:');
      existingUsers.forEach((u) => {
        console.log(`  - ${u.name} (${u.email}) - Role: ${u.role}`);
      });
      return;
    }

    // Create dev profiles
    console.log('👨‍💻 Creating developer profiles...');
    for (const devProfile of DEV_PROFILES) {
      const passwordHash = await bcrypt.hash(devProfile.password, 10);
      const user = db.createUser({
        name: devProfile.name,
        email: devProfile.email,
        passwordHash,
        preferences: devProfile.preferences,
        role: 'admin',
      });
      console.log(`  ✓ ${user.name} (${user.email}) - Admin`);

      // Add 1-2 vehicles to each dev user
      const vehicleCount = 1 + Math.floor(Math.random() * 2);
      for (let i = 0; i < vehicleCount; i++) {
        const v = VEHICLES[Math.floor(Math.random() * VEHICLES.length)];
        const vehicle = db.createVehicle({
          make: v.make,
          model: v.model,
          year: v.year,
          userId: user.id,
        });
        console.log(`    └─ ${vehicle.make} ${vehicle.model} (${vehicle.year})`);
      }
    }

    // Create demo profiles with variety
    console.log('\n📋 Creating demo profiles...');
    for (let i = 0; i < DEMO_NAMES.length; i++) {
      const name = DEMO_NAMES[i];
      // Use dev email or phone for each demo, rotating between the two devs
      const devIdx = i % DEV_PROFILES.length;
      const devProfile = DEV_PROFILES[devIdx];
      const email = `demo${i + 1}-${devProfile.email.split('@')[0]}@driving-mvp.test`;
      const password = 'DemoPass123!';

      const passwordHash = await bcrypt.hash(password, 10);
      const colorPrefs = COLOR_PREFERENCE_SETS[i % COLOR_PREFERENCE_SETS.length];
      const user = db.createUser({
        name,
        email,
        passwordHash,
        preferences: colorPrefs,
        role: 'user',
      });
      console.log(`  ✓ ${user.name} (${user.email})`);

      // Add 1 vehicle to each demo user
      const vehicleIdx = Math.floor(Math.random() * VEHICLES.length);
      const v = VEHICLES[vehicleIdx];
      const vehicle = db.createVehicle({
        make: v.make,
        model: v.model,
        year: v.year,
        userId: user.id,
      });
      console.log(`    └─ ${vehicle.make} ${vehicle.model}`);
    }

    // Get all users for group assignments
    const allUsers = db.getUsers();
    const groups = db.getGroups();
    const allRidersGroup = groups.find((g) => g.id === 'g_all');

    if (allRidersGroup) {
      console.log('\n👥 Adding users to "All Riders" group...');
      allUsers.forEach((user) => {
        try {
          db.addGroupUser(allRidersGroup.id, user.id);
          console.log(`  ✓ Added ${user.name}`);
        } catch (err) {
          // User might already be in group
          if (!err.message.includes('UNIQUE')) {
            console.error(`  ✗ Failed to add ${user.name}:`, err.message);
          }
        }
      });
    }

    // Create a sample private group for dev users
    console.log('\n🔐 Creating "Dev Group" for developers...');
    const devGroup = db.createGroup({
      name: 'Dev Group',
      isPrivate: 1,
      categoryIds: [],
    });
    console.log(`  ✓ Created group: ${devGroup.name}`);

    const devUsers = allUsers.filter((u) => u.role === 'admin');
    devUsers.forEach((user) => {
      try {
        db.addGroupUser(devGroup.id, user.id);
        console.log(`  ✓ Added ${user.name}`);
      } catch (err) {
        if (!err.message.includes('UNIQUE')) {
          console.error(`  ✗ Failed to add ${user.name}:`, err.message);
        }
      }
    });

    console.log('\n✅ Database seeding complete!\n');
    console.log('🔐 Developer Credentials:');
    DEV_PROFILES.forEach((p) => {
      console.log(`  Email: ${p.email}`);
      console.log(`  Password: ${p.password}\n`);
    });

    console.log('📋 Demo Profile Credentials:');
    DEMO_NAMES.forEach((name, i) => {
      const devIdx = i % DEV_PROFILES.length;
      const devProfile = DEV_PROFILES[devIdx];
      const email = `demo${i + 1}-${devProfile.email.split('@')[0]}@driving-mvp.test`;
      console.log(`  Email: ${email}`);
      console.log(`  Password: DemoPass123!\n`);
    });
  } catch (err) {
    console.error('❌ Seeding failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

// Run if executed directly
if (require.main === module) {
  seedDatabase().then(() => process.exit(0)).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = seedDatabase;
