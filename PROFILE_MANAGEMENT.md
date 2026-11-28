# Driving MVP - Profile & Group Management System

> Local development/demo notes only. The seed accounts and passwords are not production credentials. Do not expose a database created by `seed.js` on a public deployment.

## Overview
This document summarizes the improvements made to profile handling, database seeding, and group management capabilities.

## What's Been Implemented

### 1. Database Seeding with Pre-populated Profiles ✅
**File:** `seed.js`

Created a comprehensive database seeding script that:
- **Developer Profiles** (Admin access):
  - `dev1@driving-mvp.test` / `DevPass123!`
  - `dev2@driving-mvp.test` / `DevPass123!`

- **Demo Profiles** (Regular user access):
  - `demo1-dev1@driving-mvp.test` / `DemoPass123!` - Alex Runner
  - `demo2-dev2@driving-mvp.test` / `DemoPass123!` - Jordan Walker
  - `demo3-dev1@driving-mvp.test` / `DemoPass123!` - Casey Driver
  - `demo4-dev2@driving-mvp.test` / `DemoPass123!` - Morgan Rider
  - `demo5-dev1@driving-mvp.test` / `DemoPass123!` - Quinn Navigator

Each profile includes:
- Unique name and email
- Pre-configured color preferences for routes and warnings
- At least one vehicle (randomly assigned from available makes/models)
- Automatic membership in "All Riders" public group
- Dev profiles are automatically added to private "Dev Group"

**Usage:**
```bash
cd driving-mvp-api
node seed.js     # Generate fresh database with demo data
npm start        # Start server
```

`seed.js` skips seeding when users already exist. To start over, back up the local database and upload directory first, then explicitly remove or replace the configured `DB_FILE`.

### 2. Improved Login Screen ✅
**File:** `Login.js`

Enhanced login experience with:
- **Quick Access Buttons**: One-click login for dev and demo profiles
- Color-coded profile types (blue for dev, gray for demo)
- Manual credential entry option for custom accounts
- Seamless switching between quick access and manual entry

**Features:**
- Touch-and-login for testing
- Support for creating new custom profiles
- Visual hierarchy for common profiles

### 3. Database Enhancements ✅
**File:** `db.js`

#### New Table: `groupInvitations`
Tracks user invitations to groups with:
- Invitation ID, group ID, sender, recipient
- Status tracking (pending, accepted, declined)
- Unique constraint per group/from/to combination
- Timestamps for audit trails

#### New Functions:
- `getGroupInvitations(userId, status)` - Fetch user's invitations
- `createGroupInvitation(groupId, fromUserId, toUserId)` - Send invite
- `getGroupInvitation(inviteId)` - Get specific invitation
- `acceptGroupInvitation(inviteId)` - Accept invite + add to group
- `declineGroupInvitation(inviteId)` - Decline invite
- `cancelGroupInvitation(inviteId)` - Cancel/delete invitation

### 4. Group Management API Endpoints ✅
**File:** `server.js`

#### Invitation Endpoints:
```
GET    /api/groups/:gid/invitations          - List pending invites for group
POST   /api/groups/:gid/invitations          - Send invitation to user
GET    /api/invitations                      - Get all invitations for current user
POST   /api/invitations/:invId/accept        - Accept invitation
POST   /api/invitations/:invId/decline       - Decline invitation
DELETE /api/invitations/:invId               - Cancel/delete invitation
```

#### Security:
- Authentication required (Bearer token)
- Group membership verification for sending invites
- Prevents duplicate invitations
- Prevents inviting existing members
- User can only accept/decline their own invitations

### 5. Color Preferences System ✅
**Files:** `Preferences.js`, `UserContext.js`, `db.js`, `server.js`

Color preference options with safe defaults:
- **Live Route Color**: Real-time tracking color (default: blue)
- **Official Route Color**: Pre-recorded trail color (default: black)
- **Warning Color 1**: Moderate speed threshold (default: orange)
- **Warning Color 2**: Critical speed threshold (default: red)
- **Warning Thresholds**: Customizable speed limits (default: 50 & 75 ft/s)

Preferences are:
- Stored per user in database
- Synced via `/api/users/:uid/preferences` endpoint
- Loaded on app startup
- Updated via Preferences screen

### 6. Group Access Control ✅
**Concepts Implemented:**
- **Public Groups**: Visible to all users
- **Private Groups**: Only visible to members
- **Group Membership**: User must be invited or added explicitly
- **Trail Visibility**: Can be scoped to groups (future implementation)
- **Route Sharing**: Routes can be associated with groups for shared visibility

## Database Schema

### New Grouping Relationships:
```
Users (1) ──── (Many) GroupMembers (Many) ──── (1) Groups
         ──── (Many) GroupInvitations

Trails (1) ──── (Many) GroupTrails (Many) ──── (1) Groups
Routes can reference: groupId (optional)
```

## Testing Quick Start

### 1. Start API Server
```bash
cd c:\Users\jaket\driving-mvp-api
npm start
# Server should listen on http://localhost:3000
```

### 2. Test Login Flow
- Open app and navigate to Login screen
- Click any Quick Access profile button
- App should authenticate and navigate to main app

### 3. Test with Dev Account
```bash
Email:    dev1@driving-mvp.test
Password: DevPass123!
```

### 4. Test Group Management (API)
```bash
# Get all groups
curl http://localhost:3000/api/groups

# Get group members
curl http://localhost:3000/api/groups/g_all/users

# Send invitation (requires auth)
curl -X POST http://localhost:3000/api/groups/g_all/invitations \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"toUserId":"user-id-here"}'
```

## Next Steps / Recommendations

1. **Trail Visibility Settings**
   - Allow trails to be marked private/public
   - Filter visible trails based on user's groups
   - Share trails within specific groups

2. **Notifications**
   - Notify user when invited to group
   - Add delivery through a notification provider

3. **Group Features**
   - Group owner/admin roles
   - Group settings/description

4. **Activity Feed**
   - Show routes shared by group members
   - Track group activity/leaderboards

## Troubleshooting

**Issue:** "Cannot read property 'Item' of undefined" on AddTrail
- **Solution:** Fixed by installing `@react-native-picker/picker` package

**Issue:** Database not seeding
- **Solution:** `seed.js` skips databases with existing users. To reset, back up the database and upload directory, then explicitly use a fresh `DB_FILE`.

**Issue:** Login credentials not working
- **Solution:** Verify `data.sqlite` exists and `npm start` was run in API directory

## Files Modified

- ✅ `driving-mvp-api/seed.js` - NEW: Database seeding script
- ✅ `driving-mvp-api/db.js` - Added group invitation functions
- ✅ `driving-mvp-api/server.js` - Added invitation API endpoints
- ✅ `driving-mvp-app/Login.js` - Enhanced with quick profile access
- ✅ `driving-mvp-app/AddTrail.js` - Fixed Picker import issue
- ✅ `driving-mvp-app/package.json` - Added @react-native-picker/picker

## Demo Credentials

The local seed script prints its demo credentials when it runs. The `driving-mvp.test` email domain is reserved for test accounts; never reuse these passwords or seed credentials in a public deployment.
