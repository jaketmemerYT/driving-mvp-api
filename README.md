# Driving MVP API

Express backend for the [Driving MVP Expo app](https://github.com/jaketmemerYT/driving-mvp-app). It provides authentication, profiles, vehicles, groups and invitations, trails, recorded routes, leaderboards, and vehicle-photo uploads.

## Local Development

```sh
npm install
copy .env.example .env
```

Set a unique, long `JWT_SECRET` in `.env` before starting the service. Then:

```sh
npm start
```

The default port is `3000`; set `PORT` to override. `GET /api/health` is the readiness endpoint. The app can use the Windows `run_all.bat` workflow to start the API and development tunnels together.

## Persistence

- `DB_FILE` optionally selects the SQLite database path; the default is `data.sqlite`.
- Profiles, preferences, vehicles, groups, trails, routes, invitations, and settings are stored in SQLite.
- Vehicle image bytes are written to `uploads/vehicles/` (or `UPLOAD_DIR/vehicles/` when configured). The database stores a relative `photoPath`, not the image bytes.
- Preserve the database file and upload directory together when backing up or moving a deployment.
- SQLite databases, legacy JSON backups (`*.json.old*`), and uploaded media are ignored by Git. Local user/demo data and photos are not included in repository clones.

To create local demo profiles and vehicles, run `node seed.js`. It does not create vehicle photos or completed runs; upload images and record runs in the app to populate local thumbnails and leaderboards. Seed credentials are for local demonstration only and must not be used in a public deployment.

For production, set `JWT_SECRET` through the host's secret manager, use HTTPS, and configure durable shared storage. A multi-instance deployment should move from local SQLite to a managed database and from local uploads to object storage.

## Checks

```sh
npm run test:all
```

This runs database, runtime API, and photo-upload smoke tests. The smoke tests use in-memory databases and temporary upload directories; they do not modify local demo data.

See the app repository's [architecture diagrams](https://github.com/jaketmemerYT/driving-mvp-app/blob/main/ARCHITECTURE.md) for the Expo, ngrok, API, route-recording, and deployment flows.
