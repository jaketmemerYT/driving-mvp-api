// migrate_photo_urls.js
// One-time migration: convert vehicles[].photoUrl -> vehicles[].photoPath
// Run with: node migrate_photo_urls.js

const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, 'db.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

function loadDb() {
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function backupDb() {
  const bak = `${DB_FILE}.bak-${timestamp()}`;
  fs.copyFileSync(DB_FILE, bak);
  return bak;
}

// Extract path after "/uploads/" from an absolute or relative URL.
// Examples:
//   https://xyz.ngrok-free.app/uploads/vehicles/abc.jpg -> "vehicles/abc.jpg"
//   /uploads/vehicles/abc.jpg                            -> "vehicles/abc.jpg"
function extractPhotoPath(photoUrl) {
  if (!photoUrl || typeof photoUrl !== 'string') return null;
  try {
    if (/^https?:\/\//i.test(photoUrl)) {
      const u = new URL(photoUrl);
      const m = u.pathname.match(/^\/uploads\/(.+)$/);
      return m ? m[1] : null;
    }
    // relative case
    const m = photoUrl.match(/^\/?uploads\/(.+)$/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function main() {
  if (!fs.existsSync(DB_FILE)) {
    console.error('db.json not found next to migrate_photo_urls.js');
    process.exit(1);
  }
  const db = loadDb();
  if (!Array.isArray(db.vehicles)) {
    console.error('No vehicles array in db.json; nothing to do.');
    process.exit(0);
  }

  const bak = backupDb();
  console.log(`Backed up DB to: ${bak}`);

  let changed = 0;
  let deletedUrl = 0;
  let missingFiles = 0;

  db.vehicles = db.vehicles.map((v) => {
    // If already migrated and no absolute URL dangling, keep as-is.
    if (v.photoPath) {
      // If both exist, prefer path; drop the absolute url to avoid stale ngrok links
      if (v.photoUrl) {
        delete v.photoUrl;
        deletedUrl++;
      }
      return v;
    }

    if (!v.photoUrl) return v;

    const rel = extractPhotoPath(v.photoUrl);
    if (!rel) {
      // Can't safely derive; leave as-is (server will still serve absolute photoUrl but it's brittle)
      return v;
    }

    const abs = path.join(UPLOAD_DIR, rel);
    if (fs.existsSync(abs)) {
      v.photoPath = rel;
      delete v.photoUrl; // remove brittle absolute URL
      changed++;
      return v;
    } else {
      // File not found; keep photoUrl as-is so UI doesn't break.
      missingFiles++;
      return v;
    }
  });

  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  console.log(`Migration complete.`);
  console.log(`  Converted -> photoPath: ${changed}`);
  console.log(`  Removed stale photoUrl alongside photoPath: ${deletedUrl}`);
  if (missingFiles > 0) {
    console.log(
      `  WARNING: ${missingFiles} record(s) had photoUrl pointing outside /uploads or files missing on disk; left photoUrl unchanged.`
    );
  }
}

main();
