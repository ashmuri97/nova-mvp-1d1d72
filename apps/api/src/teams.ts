import { HttpError } from './router.js';
import type { DataStore } from './store/types.js';

/**
 * Scale & Governance, Phase 7 tranche 4: teams (single-tenant, honest).
 *
 * A team is a named group of platform users with two team roles: 'owner'
 * (exactly one — the creator; transfer is NOT built, stated rather than
 * pretended) and 'member'. Teams are NOT multi-tenant organizations: NOVA
 * remains one platform, projects remain owned by a user, and a team never
 * owns anything. What a team DOES is real, but deliberately narrow: the
 * owner of a project can share it read-only with a team they belong to, and
 * the members can then view the project, its artifact list, and download or
 * export its artifacts — nothing more. Chat, runs, edits, memory, files,
 * workflows, settings and every mutation stay with the project owner, and
 * the docs say so instead of implying a workspace-level collaboration
 * feature.
 *
 * Membership is by existing account only: there are no invitations by email
 * and no signup flow — the owner adds a registered user by email, which
 * answers 404 for an unknown address (an honest miss, not a silent one).
 * Every change is audited.
 */

/** The two team roles. The owner is the creator; transfer is not built. */
export type TeamRole = 'owner' | 'member';

export interface TeamSummary {
  id: number;
  name: string;
  description: string;
  myRole: TeamRole;
  memberCount: number;
  sharedProjectCount: number;
  createdAt: string;
}

export interface TeamDetail {
  id: number;
  name: string;
  description: string;
  myRole: TeamRole;
  members: Array<{ id: number; email: string; name: string; role: TeamRole; joinedAt: string }>;
  sharedProjects: Array<{ id: number; name: string; ownerId: number; ownerEmail: string; sharedAt: string }>;
}

const NAME_MAX = 200;

async function audit(db: DataStore, userId: number, action: string, detail: string): Promise<void> {
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [userId, action, detail]);
}

/** The team row, or null — unknown teams and non-member teams are indistinguishable (honest 404s). */
async function getTeam(db: DataStore, teamId: number): Promise<{ id: number; name: string; description: string; created_by: number } | undefined> {
  return db.get('SELECT id, name, description, created_by FROM teams WHERE id = ?', [teamId]);
}

/** The requester's membership role in a team, or null when not a member. */
async function myTeamRole(db: DataStore, userId: number, teamId: number): Promise<TeamRole | null> {
  const row = await db.get<{ role: string }>('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?', [teamId, userId]);
  return (row?.role === 'owner' || row?.role === 'member') ? row.role : null;
}

/** Membership guard: 404 for unknown teams, 404 for teams the user is not in — an outsider learns nothing. */
async function requireMember(db: DataStore, userId: number, teamId: number): Promise<TeamRole> {
  const team = await getTeam(db, teamId);
  const role = team ? await myTeamRole(db, userId, teamId) : null;
  if (!team || !role) throw new HttpError(404, 'Team not found');
  return role;
}

/** Owner guard on top of the membership guard. */
async function requireOwner(db: DataStore, userId: number, teamId: number): Promise<void> {
  const role = await requireMember(db, userId, teamId);
  if (role !== 'owner') {
    throw new HttpError(403, 'Only the team owner can do this');
  }
}

// ---------- teams ----------

export async function createTeam(
  db: DataStore,
  userId: number,
  name: string,
  description: string
): Promise<TeamDetail> {
  const clean = (name ?? '').trim();
  if (!clean) throw new HttpError(400, 'Team name is required');
  if (clean.length > NAME_MAX) throw new HttpError(400, `Team name must be at most ${NAME_MAX} characters`);
  const desc = (description ?? '').trim().slice(0, 2000);
  const res = await db.insert('INSERT INTO teams (name, description, created_by) VALUES (?, ?, ?)', [clean, desc, userId]);
  await db.run('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)', [res.id, userId, 'owner']);
  await audit(db, userId, 'team.create', `team ${res.id} ("${clean}") created`);
  return teamDetail(db, userId, res.id);
}

export async function listTeams(db: DataStore, userId: number): Promise<TeamSummary[]> {
  const rows = await db.all<{ id: number; name: string; description: string; myRole: string; createdAt: string; memberCount: number; sharedProjectCount: number }>(
    `SELECT t.id, t.name, t.description, tm.role AS myRole, t.created_at AS createdAt,
            (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS memberCount,
            (SELECT COUNT(*) FROM project_shares ps WHERE ps.team_id = t.id) AS sharedProjectCount
     FROM teams t JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = ?
     ORDER BY t.id ASC`,
    [userId]
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, description: r.description,
    myRole: r.myRole === 'owner' ? 'owner' : 'member',
    memberCount: Number(r.memberCount ?? 0),
    sharedProjectCount: Number(r.sharedProjectCount ?? 0),
    createdAt: r.createdAt,
  }));
}

export async function teamDetail(db: DataStore, userId: number, teamId: number): Promise<TeamDetail> {
  const role = await requireMember(db, userId, teamId);
  const team = await getTeam(db, teamId);
  const members = await db.all<{ id: number; email: string; name: string; role: string; joinedAt: string }>(
    `SELECT u.id, u.email, u.name, tm.role, tm.created_at AS joinedAt
     FROM team_members tm JOIN users u ON u.id = tm.user_id
     WHERE tm.team_id = ? ORDER BY tm.id ASC`,
    [teamId]
  );
  const sharedProjects = await db.all<{ id: number; name: string; ownerId: number; ownerEmail: string; sharedAt: string }>(
    `SELECT p.id, p.name, p.user_id AS ownerId, u.email AS ownerEmail, ps.created_at AS sharedAt
     FROM project_shares ps JOIN projects p ON p.id = ps.project_id JOIN users u ON u.id = p.user_id
     WHERE ps.team_id = ? ORDER BY ps.id ASC`,
    [teamId]
  );
  return {
    id: team!.id, name: team!.name, description: team!.description, myRole: role,
    members: members.map((m) => ({
      id: m.id, email: m.email, name: m.name,
      role: m.role === 'owner' ? 'owner' : 'member', joinedAt: m.joinedAt,
    })),
    sharedProjects,
  };
}

// ---------- membership ----------

export async function addTeamMember(
  db: DataStore,
  actorId: number,
  teamId: number,
  email: string
): Promise<TeamDetail> {
  await requireOwner(db, actorId, teamId);
  const normalized = (email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new HttpError(400, 'Invalid email address');
  }
  const target = await db.get<{ id: number }>('SELECT id FROM users WHERE email = ?', [normalized]);
  if (!target) throw new HttpError(404, 'No registered user with this email');
  const dup = await db.get<{ id: number }>('SELECT id FROM team_members WHERE team_id = ? AND user_id = ?', [teamId, target.id]);
  if (dup) throw new HttpError(409, 'User is already a member of this team');
  await db.run('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)', [teamId, target.id, 'member']);
  await audit(db, actorId, 'team.member_added', `user ${target.id} (${normalized}) added to team ${teamId}`);
  return teamDetail(db, actorId, teamId);
}

export async function removeTeamMember(
  db: DataStore,
  actorId: number,
  teamId: number,
  memberUserId: number
): Promise<TeamDetail> {
  await requireOwner(db, actorId, teamId);
  const row = await db.get<{ id: number; role: string }>(
    'SELECT id, role FROM team_members WHERE team_id = ? AND user_id = ?',
    [teamId, memberUserId]
  );
  if (!row) throw new HttpError(404, 'Member not found');
  if (row.role === 'owner') {
    throw new HttpError(400, 'The team owner cannot be removed — ownership transfer is not built (delete the team instead)');
  }
  await db.run('DELETE FROM team_members WHERE id = ?', [row.id]);
  await audit(db, actorId, 'team.member_removed', `user ${memberUserId} removed from team ${teamId}`);
  return teamDetail(db, actorId, teamId);
}

export async function leaveTeam(db: DataStore, userId: number, teamId: number): Promise<{ ok: boolean }> {
  const role = await requireMember(db, userId, teamId);
  if (role === 'owner') {
    throw new HttpError(400, 'The team owner cannot leave — delete the team instead (ownership transfer is not built)');
  }
  await db.run('DELETE FROM team_members WHERE team_id = ? AND user_id = ?', [teamId, userId]);
  await audit(db, userId, 'team.member_left', `user ${userId} left team ${teamId}`);
  return { ok: true };
}

export async function deleteTeam(db: DataStore, userId: number, teamId: number): Promise<{ ok: boolean }> {
  await requireOwner(db, userId, teamId);
  const team = await getTeam(db, teamId);
  // Deleting a team deletes its memberships and its project shares: a share
  // cannot outlive the team that granted it (stated, not hidden).
  await db.run('DELETE FROM teams WHERE id = ?', [teamId]);
  await audit(db, userId, 'team.delete', `team ${teamId} ("${team!.name}") deleted — its shares are gone with it`);
  return { ok: true };
}

// ---------- project sharing (read-only, owner-granted) ----------

export async function shareProject(
  db: DataStore,
  actorId: number,
  projectId: number,
  teamId: number
): Promise<{ ok: boolean }> {
  const project = await db.get<{ id: number; user_id: number; name: string }>(
    'SELECT id, user_id, name FROM projects WHERE id = ?',
    [projectId]
  );
  if (!project || project.user_id !== actorId) throw new HttpError(404, 'Project not found');
  const team = await getTeam(db, teamId);
  const role = team ? await myTeamRole(db, actorId, teamId) : null;
  // The sharer must own the project AND belong to the team: nobody shares a
  // project into a group they are not part of.
  if (!team || !role) throw new HttpError(team ? 403 : 404, team ? 'You are not a member of this team' : 'Team not found');
  const dup = await db.get<{ id: number }>('SELECT id FROM project_shares WHERE project_id = ? AND team_id = ?', [projectId, teamId]);
  if (dup) throw new HttpError(409, 'Project already shared with this team');
  await db.run('INSERT INTO project_shares (project_id, team_id, created_by) VALUES (?, ?, ?)', [projectId, teamId, actorId]);
  await audit(db, actorId, 'project.share', `project ${projectId} ("${project.name}") shared read-only with team ${teamId} ("${team.name}")`);
  return { ok: true };
}

export async function unshareProject(
  db: DataStore,
  actorId: number,
  projectId: number,
  teamId: number
): Promise<{ ok: boolean }> {
  const project = await db.get<{ id: number; user_id: number }>('SELECT id, user_id FROM projects WHERE id = ?', [projectId]);
  if (!project || project.user_id !== actorId) throw new HttpError(404, 'Project not found');
  const row = await db.get<{ id: number }>('SELECT id FROM project_shares WHERE project_id = ? AND team_id = ?', [projectId, teamId]);
  if (!row) throw new HttpError(404, 'Share not found');
  await db.run('DELETE FROM project_shares WHERE id = ?', [row.id]);
  await audit(db, actorId, 'project.unshare', `project ${projectId} unshared from team ${teamId}`);
  return { ok: true };
}

/**
 * Read-level access to a project: 'owner', 'member' (of a team the project is
 * shared with) or null. Every read path that opens to shared members goes
 * through this; every mutation keeps its strict owner check.
 */
export async function projectAccess(
  db: DataStore,
  userId: number,
  projectId: number
): Promise<'owner' | 'member' | null> {
  const owned = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM projects WHERE id = ? AND user_id = ?', [projectId, userId]);
  if (Number(owned?.n ?? 0) > 0) return 'owner';
  const shared = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM project_shares ps
     JOIN team_members tm ON tm.team_id = ps.team_id AND tm.user_id = ?
     WHERE ps.project_id = ?`,
    [userId, projectId]
  );
  return Number(shared?.n ?? 0) > 0 ? 'member' : null;
}
