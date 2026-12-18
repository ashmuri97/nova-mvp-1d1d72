import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import type { DataStore } from '../src/store/types.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { HttpError } from '../src/router.js';
import { setUserRole } from '../src/rbac.js';
import {
  createTeam, listTeams, teamDetail, addTeamMember, removeTeamMember,
  leaveTeam, deleteTeam, shareProject, unshareProject, projectAccess,
} from '../src/teams.js';
import { getArtifactReadable } from '../src/artifacts/artifacts.js';

/**
 * Scale & Governance, tranche 4: RBAC & teams (Phase 7).
 *
 * Coverage: migration 13 (teams, team_members with UNIQUE membership,
 * project_shares), role management (the audited path that replaces ADR-021's
 * documented direct SQL UPDATE — validation, audit, and the invariant that
 * the platform always keeps at least one administrator), the team lifecycle
 * (create, membership by existing account only, owner-only mutations, leave,
 * delete that takes the shares with it), read-only project sharing (the
 * sharer must own the project AND belong to the team; members read the
 * project and its artifacts; outsiders see honest 404s), and one HTTP
 * deployment test for the whole thing over the wire.
 */

const isHttpError = (status: number, match?: RegExp) => (err: unknown): boolean =>
  err instanceof HttpError && err.status === status && (!match || match.test(err.message));

/** A fresh store with two users: the first bootstraps as admin. */
async function seedTwo() {
  const db = openDatabase(':memory:');
  const admin = await registerUser(db, 'owner@test.com', 'password-123', 'مالك');
  const member = await registerUser(db, 'member@test.com', 'password-123', 'عضو');
  return { db, admin, member };
}

async function makeProject(db: DataStore, userId: number, name = 'مشروع تجريبي'): Promise<number> {
  const res = await db.insert('INSERT INTO projects (user_id, name, description) VALUES (?, ?, ?)', [userId, name, '']);
  return res.id;
}

async function auditDetails(db: DataStore, action: string): Promise<string[]> {
  const rows = await db.all<{ detail: string }>('SELECT detail FROM audit_log WHERE action = ? ORDER BY id', [action]);
  return rows.map((r) => r.detail);
}

// ---------- migration 13 ----------

test('migration 13 creates the team tables, and membership is UNIQUE per team', async () => {
  const db = openDatabase(':memory:');
  const status = await migrationStatus(db);
  // Unpinned from a literal version: a later tranche's migration must not
  // break this suite — the ledger's latest is always the registry's last.
  assert.equal(status.latest, MIGRATIONS[MIGRATIONS.length - 1].version);
  const applied = status.applied.map((m) => m.version);
  assert.ok(applied.includes(13));
  assert.equal(MIGRATIONS.find((m) => m.version === 13)?.name, 'rbac-teams');

  const team = await db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_members'");
  assert.ok(team, 'team_members exists');
  const user = await registerUser(db, 'fk@test.com', 'password-123', 'مستخدم');
  const res = await db.insert('INSERT INTO teams (name, created_by) VALUES (?, ?)', ['فريق', user.id]);
  await db.run('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)', [res.id, user.id, 'owner']);
  await assert.rejects(
    db.run('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)', [res.id, user.id, 'member']),
    /UNIQUE/i,
    'the same user cannot be a member twice'
  );
});

// ---------- role management (RBAC) ----------

test('setUserRole refuses invalid roles, unknown users and non-changes', async () => {
  const { db, admin } = await seedTwo();
  await assert.rejects(setUserRole(db, admin.id, admin.id, 'superadmin'), isHttpError(400, /admin or user/));
  await assert.rejects(setUserRole(db, admin.id, 999, 'admin'), isHttpError(404, /User not found/));
  await assert.rejects(setUserRole(db, admin.id, admin.id, 'admin'), isHttpError(400, /already has the role/));
});

test('setUserRole promotes and demotes with an audit row for every change', async () => {
  const { db, admin, member } = await seedTwo();
  const promoted = await setUserRole(db, admin.id, member.id, 'admin');
  assert.equal(promoted.role, 'admin');
  assert.equal(promoted.email, 'member@test.com');
  const demoted = await setUserRole(db, admin.id, member.id, 'user');
  assert.equal(demoted.role, 'user');

  const details = await auditDetails(db, 'user.role_changed');
  assert.equal(details.length, 2, 'one audit row per accepted change');
  assert.match(details[0]!, /from 'user' to 'admin'/);
  assert.match(details[1]!, /from 'admin' to 'user'/);
  assert.match(details[0]!, new RegExp(`actor ${admin.id}`));
  // The live role is what counts: authorization reads it per request.
  const row = await db.get<{ role: string }>('SELECT role FROM users WHERE id = ?', [member.id]);
  assert.equal(row!.role, 'user');
});

test('the platform never loses its last administrator', async () => {
  const { db, admin, member } = await seedTwo();
  // The sole admin may not step down.
  await assert.rejects(setUserRole(db, admin.id, admin.id, 'user'), isHttpError(409, /last administrator/));
  // With a second admin, stepping down becomes possible — and leaves one.
  await setUserRole(db, admin.id, member.id, 'admin');
  const stepped = await setUserRole(db, member.id, member.id, 'user');
  assert.equal(stepped.role, 'user');
  const admins = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  assert.equal(Number(admins!.n), 1);
});

// ---------- team lifecycle ----------

test('createTeam validates the name and bootstraps the creator as the single owner', async () => {
  const { db, admin } = await seedTwo();
  await assert.rejects(createTeam(db, admin.id, '   ', ''), isHttpError(400, /name is required/));
  await assert.rejects(createTeam(db, admin.id, 'x'.repeat(201), ''), isHttpError(400, /200/));

  const team = await createTeam(db, admin.id, 'فريق المحتوى', 'فريق لكتابة المحتوى');
  assert.equal(team.name, 'فريق المحتوى');
  assert.equal(team.myRole, 'owner');
  assert.equal(team.members.length, 1, 'the creator is the only member at birth');
  assert.equal(team.members[0]!.role, 'owner');
  assert.deepEqual(await auditDetails(db, 'team.create'), [`team ${team.id} ("فريق المحتوى") created`]);

  const mine = await listTeams(db, admin.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.myRole, 'owner');
  assert.equal(mine[0]!.memberCount, 1);
  assert.equal(mine[0]!.sharedProjectCount, 0);
});

test('membership is by existing account only, added by the owner', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');

  await assert.rejects(addTeamMember(db, admin.id, team.id, 'not-an-email'), isHttpError(400, /Invalid email/));
  await assert.rejects(addTeamMember(db, admin.id, team.id, 'ghost@test.com'), isHttpError(404, /No registered user/));

  // Mixed case resolves to the same registered account (emails normalize).
  const detail = await addTeamMember(db, admin.id, team.id, 'Member@Test.com');
  assert.equal(detail.members.length, 2);
  assert.equal(detail.members[1]!.role, 'member');
  assert.ok((await auditDetails(db, 'team.member_added')).some((d) => d.includes(`to team ${team.id}`)));

  // Only the owner adds members; duplicates are honest 409s.
  await assert.rejects(addTeamMember(db, member.id, team.id, 'owner@test.com'), isHttpError(403, /owner can do this/));
  await assert.rejects(addTeamMember(db, admin.id, team.id, 'member@test.com'), isHttpError(409, /already a member/));

  // An outsider cannot even see the team (unknown and non-member are the same 404).
  const outsider = await registerUser(db, 'outsider@test.com', 'password-123', 'خارجي');
  await assert.rejects(teamDetail(db, outsider.id, team.id), isHttpError(404, /Team not found/));
});

test('members can be removed by the owner, but the owner cannot be removed', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');
  await addTeamMember(db, admin.id, team.id, 'member@test.com');

  await assert.rejects(removeTeamMember(db, member.id, team.id, admin.id), isHttpError(403, /owner can do this/));
  await assert.rejects(removeTeamMember(db, admin.id, team.id, admin.id), isHttpError(400, /owner cannot be removed/));
  await assert.rejects(removeTeamMember(db, admin.id, team.id, 999), isHttpError(404, /Member not found/));

  const detail = await removeTeamMember(db, admin.id, team.id, member.id);
  assert.equal(detail.members.length, 1);
  assert.ok((await auditDetails(db, 'team.member_removed')).some((d) => d.includes(`user ${member.id} removed`)));
});

test('a member can leave; the owner must delete the team instead', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');
  await addTeamMember(db, admin.id, team.id, 'member@test.com');

  await assert.rejects(leaveTeam(db, admin.id, team.id), isHttpError(400, /owner cannot leave/));
  await assert.rejects(leaveTeam(db, member.id, 999), isHttpError(404, /Team not found/));

  await leaveTeam(db, member.id, team.id);
  assert.equal((await teamDetail(db, admin.id, team.id)).members.length, 1);
  assert.ok((await auditDetails(db, 'team.member_left')).some((d) => d.includes(`user ${member.id} left`)));
});

test('deleteTeam is owner-only and takes the memberships and shares with it', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');
  await addTeamMember(db, admin.id, team.id, 'member@test.com');
  const projectId = await makeProject(db, admin.id);
  await shareProject(db, admin.id, projectId, team.id);

  await assert.rejects(deleteTeam(db, member.id, team.id), isHttpError(403, /owner can do this/));
  const outsider = await registerUser(db, 'outsider@test.com', 'password-123', 'خارجي');
  await assert.rejects(deleteTeam(db, outsider.id, team.id), isHttpError(404, /Team not found/));

  await deleteTeam(db, admin.id, team.id);
  assert.equal((await listTeams(db, admin.id)).length, 0, 'the team is gone');
  const members = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM team_members');
  assert.equal(Number(members!.n), 0, 'memberships are gone');
  const shares = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM project_shares');
  assert.equal(Number(shares!.n), 0, 'shares cannot outlive their team');
  assert.ok((await auditDetails(db, 'team.delete')).some((d) => d.includes('shares are gone with it')));
});

// ---------- read-only project sharing ----------

test('sharing requires owning the project AND belonging to the team; duplicates are honest 409s', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');
  const mine = await makeProject(db, admin.id, 'مشروعي');
  const theirs = await makeProject(db, member.id, 'مشروعهم');

  await assert.rejects(shareProject(db, admin.id, theirs, team.id), isHttpError(404, /Project not found/), 'nobody shares a project they do not own');
  await assert.rejects(shareProject(db, admin.id, mine, 999), isHttpError(404, /Team not found/));

  const otherTeam = await createTeam(db, member.id, 'فريق الآخر', '');
  await assert.rejects(
    shareProject(db, admin.id, mine, otherTeam.id),
    isHttpError(403, /not a member of this team/),
    'sharing into a team the sharer does not belong to is refused'
  );

  await shareProject(db, admin.id, mine, team.id);
  await assert.rejects(shareProject(db, admin.id, mine, team.id), isHttpError(409, /already shared/));
  assert.ok((await auditDetails(db, 'project.share')).some((d) => d.includes(`read-only with team ${team.id}`)));

  const detail = await teamDetail(db, admin.id, team.id);
  assert.equal(detail.sharedProjects.length, 1);
  assert.equal(detail.sharedProjects[0]!.name, 'مشروعي');
  assert.equal(detail.sharedProjects[0]!.ownerEmail, 'owner@test.com');

  await unshareProject(db, admin.id, mine, team.id);
  await assert.rejects(unshareProject(db, admin.id, mine, team.id), isHttpError(404, /Share not found/));
  assert.ok((await auditDetails(db, 'project.unshare')).some((d) => d.includes(`team ${team.id}`)));
});

test('projectAccess separates owner, member and outsider; member reads stop where the share ends', async () => {
  const { db, admin, member } = await seedTwo();
  const team = await createTeam(db, admin.id, 'فريق', '');
  await addTeamMember(db, admin.id, team.id, 'member@test.com');
  const projectId = await makeProject(db, admin.id);
  const artifactRes = await db.insert(
    'INSERT INTO artifacts (project_id, kind, name, content, version) VALUES (?, ?, ?, ?, 1)',
    [projectId, 'document', 'مخرج', 'المحتوى']
  );
  const outsider = await registerUser(db, 'outsider@test.com', 'password-123', 'خارجي');

  assert.equal(await projectAccess(db, admin.id, projectId), 'owner');
  assert.equal(await projectAccess(db, member.id, projectId), null, 'before the share there is no access');
  await shareProject(db, admin.id, projectId, team.id);
  assert.equal(await projectAccess(db, member.id, projectId), 'member');
  assert.equal(await projectAccess(db, outsider.id, projectId), null);

  // Read-level artifact access follows the share: the member can read the
  // project's artifacts; an outsider cannot; a conversation-owned artifact
  // (no project) is never reachable through a team share.
  const readable = await getArtifactReadable(db, member.id, artifactRes.id);
  assert.equal(readable.name, 'مخرج');
  await assert.rejects(getArtifactReadable(db, outsider.id, artifactRes.id), isHttpError(404));

  const convArtifact = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (NULL, NULL, ?, ?, ?, 1)',
    ['document', 'محادثة', 'محتوى محادثة']
  );
  await assert.rejects(getArtifactReadable(db, member.id, convArtifact.id), isHttpError(404), 'no project, no share');

  // Deleting the team ends the member's access — the share dies with it.
  await deleteTeam(db, admin.id, team.id);
  assert.equal(await projectAccess(db, member.id, projectId), null);
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-rbac-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('RBAC & teams over HTTP: promotion on the wire, read-only sharing, live demotion', async () => {
  // This test walks several auth-surface routes; its limiting behaviour is
  // covered by ratelimit.test.ts, so the budget is disabled here.
  process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN = '0';
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'Content-Type': 'application/json' };
  const authJson = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const stamp = Date.now();
  const reg = (email: string, name: string) =>
    fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password-123', name }) });

  // First registration bootstraps the admin; the rest are plain users.
  const u1 = (await (await reg(`rbac-1-${stamp}@nova.test`, 'المدير')).json()) as { token: string; user: { id: number; role: string } };
  const u2 = (await (await reg(`rbac-2-${stamp}@nova.test`, 'العضو')).json()) as { token: string; user: { id: number; role: string } };
  const u3 = (await (await reg(`rbac-3-${stamp}@nova.test`, 'الخارجي')).json()) as { token: string; user: { id: number; role: string } };
  assert.equal(u1.user.role, 'admin');
  assert.equal(u2.user.role, 'user');

  // A non-admin cannot touch role management.
  const forbidden = await fetch(`${base}/api/admin/users/${u2.user.id}/role`, {
    method: 'POST', headers: authJson(u2.token), body: JSON.stringify({ role: 'admin' }),
  });
  assert.equal(forbidden.status, 403);
  const overviewDenied = await fetch(`${base}/api/admin/overview`, { headers: authJson(u2.token) });
  assert.equal(overviewDenied.status, 403);

  // Promote over the wire (the audited path that replaces the direct SQL UPDATE).
  const promote = await fetch(`${base}/api/admin/users/${u2.user.id}/role`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ role: 'admin' }),
  });
  assert.equal(promote.status, 200);
  const promoted = (await promote.json()) as { role: string };
  assert.equal(promoted.role, 'admin');
  const overviewAllowed = await fetch(`${base}/api/admin/overview`, { headers: authJson(u2.token) });
  assert.equal(overviewAllowed.status, 200, 'the same session gains admin power immediately — the role is read live');
  const badRole = await fetch(`${base}/api/admin/users/${u2.user.id}/role`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ role: 'superadmin' }),
  });
  assert.equal(badRole.status, 400);

  // With a second admin, stepping down is fine — one remains. The session
  // survives but the power is read live, so it is gone with the role.
  const stepDown = await fetch(`${base}/api/admin/users/${u2.user.id}/role`, {
    method: 'POST', headers: authJson(u2.token), body: JSON.stringify({ role: 'user' }),
  });
  assert.equal(stepDown.status, 200);
  const lostPower = await fetch(`${base}/api/admin/overview`, { headers: authJson(u2.token) });
  assert.equal(lostPower.status, 403, 'the session survives, the power is gone');

  // The last administrator can never be demoted (u1 is now the only one).
  const lastAdmin = await fetch(`${base}/api/admin/users/${u1.user.id}/role`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ role: 'user' }),
  });
  assert.equal(lastAdmin.status, 409);

  // Teams: create, add by email, share a project read-only.
  const teamRes = await fetch(`${base}/api/teams`, {
    method: 'POST', headers: authJson(u1.token),
    body: JSON.stringify({ name: 'فريق النشر', description: 'مراجعة المخرجات' }),
  });
  assert.equal(teamRes.status, 200);
  const team = (await teamRes.json()) as { id: number; myRole: string };
  assert.equal(team.myRole, 'owner');
  const addMember = await fetch(`${base}/api/teams/${team.id}/members`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ email: `rbac-2-${stamp}@nova.test` }),
  });
  assert.equal(addMember.status, 200);
  assert.equal(((await addMember.json()) as { members: unknown[] }).members.length, 2);

  const projectRes = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ name: 'مشروع مشترك' }),
  });
  const project = (await projectRes.json()) as { id: number };
  const share = await fetch(`${base}/api/projects/${project.id}/shares`, {
    method: 'POST', headers: authJson(u1.token), body: JSON.stringify({ teamId: team.id }),
  });
  assert.equal(share.status, 200);
  // Sharing somebody else's project answers an honest 404.
  const notMine = await fetch(`${base}/api/projects/${project.id}/shares`, {
    method: 'POST', headers: authJson(u3.token), body: JSON.stringify({ teamId: team.id }),
  });
  assert.equal(notMine.status, 404);

  // The member reads; the outsider sees nothing.
  const asMember = await fetch(`${base}/api/projects/${project.id}`, { headers: authJson(u2.token) });
  assert.equal(asMember.status, 200);
  const memberView = (await asMember.json()) as { access: string; name: string };
  assert.equal(memberView.access, 'member');
  assert.equal(memberView.name, 'مشروع مشترك');
  const artifactsAsMember = await fetch(`${base}/api/projects/${project.id}/artifacts`, { headers: authJson(u2.token) });
  assert.equal(artifactsAsMember.status, 200);
  assert.equal(((await artifactsAsMember.json()) as { access: string }).access, 'member');
  const asOutsider = await fetch(`${base}/api/projects/${project.id}`, { headers: authJson(u3.token) });
  assert.equal(asOutsider.status, 404);

  // Mutations stay with the owner: the member cannot rename the project.
  const mutate = await fetch(`${base}/api/projects/${project.id}`, {
    method: 'PATCH', headers: authJson(u2.token), body: JSON.stringify({ name: 'اختطاف' }),
  });
  assert.equal(mutate.status, 404);

  // Artifact downloads follow the share: seed one artifact row, then the
  // member downloads it and the outsider cannot.
  const seedDb = openDatabase(process.env.NOVA_DB_PATH!);
  const artifact = await seedDb.insert(
    'INSERT INTO artifacts (project_id, kind, name, content, version) VALUES (?, ?, ?, ?, 1)',
    [project.id, 'document', 'مخرج مشترك', 'محتوى المخرج المشترك']
  );
  const download = await fetch(`${base}/api/artifacts/${artifact.id}/download`, { headers: authJson(u2.token) });
  assert.equal(download.status, 200, 'a shared member can download a project artifact');
  assert.equal(await download.text(), 'محتوى المخرج المشترك');
  const downloadOutsider = await fetch(`${base}/api/artifacts/${artifact.id}/download`, { headers: authJson(u3.token) });
  assert.equal(downloadOutsider.status, 404);

  // Leaving the team ends the read access; the owner unshares as well.
  const leave = await fetch(`${base}/api/teams/${team.id}/leave`, { method: 'POST', headers: authJson(u2.token) });
  assert.equal(leave.status, 200);
  const afterLeave = await fetch(`${base}/api/projects/${project.id}`, { headers: authJson(u2.token) });
  assert.equal(afterLeave.status, 404);

  delete process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN;
  // Close here, not only in the after() hook: the runner can fire root hooks
  // before this test binds its socket, and a listening server keeps the
  // process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
