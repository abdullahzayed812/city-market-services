// In-memory repositories with the same semantics as the MySQL ones, for route and service
// tests. The SQL itself is covered by admin-permissions.mysql.test.ts.
import { randomUUID } from "crypto";
import { AdminPermission, UserRole } from "@city-market/shared";
import { PermissionCheckOutcome } from "@city-market/shared/node";
import { User } from "../../core/entities/user.entity";
import { Session, SessionRevokedReason, SessionSummary } from "../../core/entities/session.entity";
import { IUserRepository, UserListFilter } from "../../core/interfaces/user.repository";
import { ISessionRepository } from "../../core/interfaces/session.repository";
import { AdminPermissionTx, IAdminPermissionRepository } from "../../core/interfaces/admin-permission.repository";
import { AdminPermissionAssignment, AdminPermissionAuditEntry } from "../../core/entities/admin-permission.entity";

type PublicUser = Omit<User, "passwordHash">;
const strip = ({ passwordHash, ...rest }: User): PublicUser => rest;

export class MemoryUserRepository implements IUserRepository {
  users = new Map<string, User>();
  add(role: UserRole, over: Partial<User> = {}): User {
    const u: User = { id: randomUUID(), email: `${role.toLowerCase()}-${randomUUID()}@test`, passwordHash: "x", role, isActive: true, createdAt: new Date(), updatedAt: new Date(), ...over };
    this.users.set(u.id, u);
    return u;
  }
  async create(user: User) {
    this.users.set(user.id, user);
    return user;
  }
  async findByEmail(email: string) {
    const u = [...this.users.values()].find((x) => x.email === email);
    return u ? strip(u) : null;
  }
  async findWithPasswordByEmail(email: string) {
    return [...this.users.values()].find((x) => x.email === email) ?? null;
  }
  async findById(id: string) {
    const u = this.users.get(id);
    return u ? strip(u) : null;
  }
  async findAll(limit: number, offset: number, role?: string, filter: UserListFilter = {}) {
    return [...this.users.values()].filter((u) => (!role || u.role === role) && (filter.isActive === undefined || u.isActive === filter.isActive)).slice(offset, offset + limit).map(strip);
  }
  async countAll(role?: string) {
    return [...this.users.values()].filter((u) => !role || u.role === role).length;
  }
  async updateActivity(userId: string, isActive: boolean) {
    const u = this.users.get(userId);
    if (u) u.isActive = isActive;
  }
}

export class MemorySessionRepository implements ISessionRepository {
  sessions = new Map<string, Session>();
  async create(s: Session) {
    this.sessions.set(s.id, { ...s });
    return s;
  }
  async findByCurrentHash(h: string) {
    return [...this.sessions.values()].find((s) => s.refreshTokenHash === h) ?? null;
  }
  async findByPreviousHash(h: string) {
    return [...this.sessions.values()].find((s) => s.previousTokenHash === h) ?? null;
  }
  async rotate(id: string, u: { previousTokenHash: string; refreshTokenHash: string; lastActivity: Date; ipAddress?: string | null }) {
    const s = this.sessions.get(id)!;
    Object.assign(s, { previousTokenHash: u.previousTokenHash, refreshTokenHash: u.refreshTokenHash, lastActivity: u.lastActivity });
  }
  async revokeOne(id: string, reason: SessionRevokedReason) {
    const s = this.sessions.get(id);
    if (s) Object.assign(s, { revoked: true, revokedReason: reason, revokedAt: new Date() });
  }
  async revokeAllForUser(userId: string, reason: SessionRevokedReason) {
    this.revokeAllSync(userId, reason);
  }
  revokeAllSync(userId: string, reason: SessionRevokedReason): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.userId === userId && !s.revoked) {
        Object.assign(s, { revoked: true, revokedReason: reason, revokedAt: new Date() });
        n++;
      }
    }
    return n;
  }
  async listActiveForUser(userId: string): Promise<SessionSummary[]> {
    return [...this.sessions.values()].filter((s) => s.userId === userId && !s.revoked).map((s) => ({ ...s, isCurrent: false }));
  }
  async deleteExpired() {}
}

interface Row {
  userId: string;
  permission: AdminPermission;
  grantedBy: string | null;
  grantedAt: Date;
  revokedBy: string | null;
  revokedAt: Date | null;
}

export class MemoryPermissionRepository implements IAdminPermissionRepository {
  rows = new Map<string, Row>();
  audit: AdminPermissionAuditEntry[] = [];
  /** Test switches */
  failAudit = false;
  failReads = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly users: MemoryUserRepository, private readonly sessions: MemorySessionRepository) {}

  private key = (u: string, p: string) => `${u}|${p}`;

  /** Direct grant for test setup (no audit). */
  give(userId: string, ...perms: AdminPermission[]) {
    for (const p of perms) this.rows.set(this.key(userId, p), { userId, permission: p, grantedBy: null, grantedAt: new Date(), revokedBy: null, revokedAt: null });
  }

  // One transaction at a time (the MySQL version serializes through lockManagers), and all
  // state restored when fn throws
  transaction<T>(fn: (tx: AdminPermissionTx) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapRows = new Map([...this.rows].map(([k, v]) => [k, { ...v }]));
      const snapAudit = [...this.audit];
      const snapSessions = new Map([...this.sessions.sessions].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn(this.tx());
      } catch (err) {
        this.rows = snapRows;
        this.audit = snapAudit;
        this.sessions.sessions = snapSessions;
        throw err;
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  private tx(): AdminPermissionTx {
    return {
      lockManagers: async () =>
        [...this.rows.values()]
          .filter((r) => r.permission === AdminPermission.ADMIN_PERMISSIONS_MANAGE && r.revokedAt === null)
          .filter((r) => {
            const u = this.users.users.get(r.userId);
            return u && u.role === UserRole.ADMIN && u.isActive;
          })
          .map((r) => r.userId)
          .sort(),
      findUserForUpdate: async (id) => {
        const u = this.users.users.get(id);
        return u ? { id: u.id, role: u.role, isActive: u.isActive } : null;
      },
      findAssignmentForUpdate: async (u, p) => {
        const r = this.rows.get(this.key(u, p));
        return r ? { active: r.revokedAt === null } : null;
      },
      grant: async (u, p, by) => {
        const r: Row = { userId: u, permission: p, grantedBy: by, grantedAt: new Date(), revokedBy: null, revokedAt: null };
        this.rows.set(this.key(u, p), r);
        return { userId: u, permission: p, grantedBy: by, grantedAt: r.grantedAt };
      },
      revoke: async (u, p, by) => {
        const r = this.rows.get(this.key(u, p));
        if (r && r.revokedAt === null) Object.assign(r, { revokedBy: by, revokedAt: new Date() });
      },
      revokeAllSessions: async (u, reason) => this.sessions.revokeAllSync(u, reason),
      insertAudit: async (e) => {
        if (this.failAudit) throw new Error("audit insert failed (disk full)");
        this.audit.push({ ...e, createdAt: new Date() });
      },
    };
  }

  async listActive(userId: string) {
    if (this.failReads) throw new Error("db down");
    return [...this.rows.values()].filter((r) => r.userId === userId && r.revokedAt === null).map((r) => r.permission).sort();
  }
  async listAssignments(userId: string): Promise<AdminPermissionAssignment[]> {
    return [...this.rows.values()]
      .filter((r) => r.userId === userId && r.revokedAt === null)
      .sort((a, b) => (a.permission < b.permission ? -1 : 1))
      .map(({ userId, permission, grantedBy, grantedAt }) => ({ userId, permission, grantedBy, grantedAt }));
  }
  async listAudit(target: string, limit: number) {
    return this.audit.filter((a) => a.targetUserId === target).reverse().slice(0, limit);
  }
  async checkAccess(userId: string, sessionId: string, permission: AdminPermission | null): Promise<PermissionCheckOutcome> {
    if (this.failReads) throw new Error("db down");
    const s = this.sessions.sessions.get(sessionId);
    const u = this.users.users.get(userId);
    if (!s || s.userId !== userId || s.revoked || s.expiresAt.getTime() <= Date.now() || !u || !u.isActive || u.role !== UserRole.ADMIN) return "session_invalid";
    if (permission !== null) {
      const r = this.rows.get(this.key(userId, permission));
      if (!r || r.revokedAt !== null) return "permission_missing";
    }
    return "ok";
  }
}
