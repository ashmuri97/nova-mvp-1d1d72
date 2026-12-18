import { HttpError } from './router.js';
import type { DataStore } from './store/types.js';

/**
 * Scale & Governance, Phase 7 tranche 4: role management (RBAC).
 *
 * NOVA keeps exactly the two roles that migration 1 shipped: 'admin' and
 * 'user'. This tranche does NOT invent a third role or a fine-grained
 * permission matrix — it gives the existing role column the one thing it
 * lacked: a real, audited path to CHANGE it (ADR-021 documented the direct
 * SQL UPDATE; this replaces it, stated rather than pretended).
 *
 * The permission model stays as simple and honest as before:
 * - 'admin' can use everything a user can, plus the admin console and role
 *   management. Authorization is read LIVE from users.role on every request
 *   (requireAdmin), so a demoted admin's existing sessions keep working but
 *   lose admin power immediately — no token revocation needed, and none is
 *   pretended.
 * - 'user' is everyone else; the first registered user bootstraps as admin
 *   (see auth.ts, audited user.became_admin — unchanged).
 *
 * Guards, in order: the role value must be one of the two; the target user
 * must exist; a change must be a change (same role answers 400); and a
 * demotion may never leave the platform without an administrator — an
 * admin MAY step down, but only while another admin remains.
 */

/** The complete role vocabulary; anything else answers 400, never a silent default. */
export const ROLES = ['admin', 'user'] as const;
export type Role = (typeof ROLES)[number];

export interface RoleChangeResult {
  id: number;
  email: string;
  name: string;
  role: Role;
}

/**
 * Set a user's role. The CALLER is responsible for proving the actor is an
 * admin (routes do this with requireAdmin); this function enforces the rest.
 * Every accepted change is audited as user.role_changed with from -> to.
 */
export async function setUserRole(
  db: DataStore,
  actorId: number,
  targetUserId: number,
  role: string
): Promise<RoleChangeResult> {
  if (role !== 'admin' && role !== 'user') {
    throw new HttpError(400, 'Role must be admin or user');
  }
  const target = await db.get<{ id: number; email: string; name: string; role: string }>(
    'SELECT id, email, name, role FROM users WHERE id = ?',
    [targetUserId]
  );
  if (!target) throw new HttpError(404, 'User not found');
  if (target.role === role) {
    throw new HttpError(400, `User already has the role '${role}'`);
  }
  if (target.role === 'admin') {
    // A demotion: count the admins that would remain (the actor may be the
    // target — an admin may step down, but never the last one).
    const admins = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
    if (Number(admins?.n ?? 0) <= 1) {
      throw new HttpError(409, 'Cannot demote the last administrator');
    }
  }
  await db.run('UPDATE users SET role = ? WHERE id = ?', [role, targetUserId]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    actorId, 'user.role_changed',
    `actor ${actorId} set role of user ${targetUserId} (${target.email}) from '${target.role}' to '${role}'`,
  ]);
  return { id: target.id, email: target.email, name: target.name, role };
}
