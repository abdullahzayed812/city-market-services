// npm run db:seed:admin-permissions (also called by db:seed on a fresh database).
// Gives the designated seed ADMIN (SEED_DATA.USERS.ADMIN, admin@citymarket.com) every
// AdminPermission it has never held. Idempotent: rows that exist (held or revoked) are left
// as they are, so a revocation made by an administrator is never undone by re-seeding. No
// other account is touched: new ADMIN accounts start with no permissions.
import { SEED_DATA } from "@city-market/shared";
import { Database, IDatabase } from "@city-market/shared/node";
import { config } from "../../config/env";
import { AdminPermissionRepository } from "../repositories/admin-permission.repository";
import { AdminPermissionService } from "../../application/services/admin-permission.service";

export const seedAdminPermissions = async (db: Pick<IDatabase, "getPool">) => {
  const granted = await new AdminPermissionService(new AdminPermissionRepository(db)).seedAll(SEED_DATA.USERS.ADMIN);
  console.log(
    granted.length
      ? `[auth db:seed] seed admin granted ${granted.length} permission(s): ${granted.join(", ")}`
      : "[auth db:seed] seed admin permissions: nothing to grant (already present, revoked on purpose, or no active seed admin)",
  );
  return granted;
};

if (require.main === module) {
  const db = new Database({ host: config.dbHost, port: config.dbPort, user: config.dbUser, password: config.dbPassword, database: config.dbName });
  seedAdminPermissions(db)
    .then(() => db.close())
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error("[auth db:seed] admin permissions failed:", err?.message ?? err);
      await db.close().catch(() => {});
      process.exit(1);
    });
}
