import { prisma } from "../../config/db";
import { measurePasswordCheck, timeVerification } from "../../metrics";
import { passwordWork } from "./password-work";
import bcrypt from "bcrypt";
import legacyBcrypt from "bcryptjs";
import { Admin } from "@prisma/client";

/**
 * Auth Repository
 *
 * Database access layer for authentication operations.
 * Handles admin account management and password security.
 *
 * **Password Security:**
 * - Uses asynchronous native bcrypt to keep CPU work off the event loop
 * - Configurable salt rounds from environment (BCRYPT_ROUNDS)
 * - Passwords never stored in plain text
 * - Comparison done through bcrypt.compare (timing-safe)
 *
 * **Admin Management:**
 * - Lookup by email (for login)
 * - Lookup by ID (for session validation)
 * - Account creation with hashed password
 * - Account updates (profile, password changes)
 *
 * **Security Best Practices:**
 * - Email lookups are case-sensitive (normalized at service layer)
 * - Password verification uses timing-safe comparison
 * - Hash rounds configurable for performance vs security tradeoff
 *
 * @see {@link https://github.com/kelektiv/node.bcrypt.js bcrypt documentation}
 */
export class AuthRepository {
  // Password login needs the 2FA flag, never the encrypted seed or backup codes.
  async findForLogin(email: string) {
    return prisma.admin.findUnique({
      where: { email },
      select: {
        id: true, email: true, name: true, role: true, password: true,
        isActive: true, twoFactorEnabled: true,
      },
    });
  }

  async findAdminByEmail(email: string): Promise<Admin | null> {
    return prisma.admin.findUnique({
      where: { email },
    });
  }

  async findAdminById(id: string): Promise<Admin | null> {
    return prisma.admin.findUnique({
      where: { id },
    });
  }

  // Only one concurrent verification can consume a given backup code.
  async consumeBackupCode(id: string, previous: string, remaining: string): Promise<boolean> {
    const result = await prisma.admin.updateMany({
      where: { id, twoFactorEnabled: true, backupCodes: previous },
      data: { backupCodes: remaining },
    });
    return result.count === 1;
  }

  async updateAdmin(id: string, data: Partial<Admin>): Promise<Admin> {
    return prisma.admin.update({
      where: { id },
      data,
    });
  }

  async createAdmin(
    email: string,
    password: string,
    name: string,
  ): Promise<Admin> {
    return prisma.admin.create({
      data: {
        email,
        password,
        name,
      },
    });
  }

  async verifyPassword(
    plainPassword: string,
    hashedPassword: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    // Keep the previous verifier for legacy prefixes outside native bcrypt's
    // supported 2a/2b formats. Never retry a failed native comparison.
    const legacy = hashedPassword.startsWith("$2y$") || hashedPassword.startsWith("$2$");
    const compare = legacy
      ? () => legacyBcrypt.compare(plainPassword, hashedPassword)
      : () => bcrypt.compare(plainPassword, hashedPassword);
    return measurePasswordCheck(() => passwordWork(() => timeVerification(compare), signal));
  }

  async hashPassword(password: string): Promise<string> {
    const { BCRYPT_ROUNDS } = await import("../../config/env").then(
      (m) => m.env,
    );
    return passwordWork(() => bcrypt.hash(password, BCRYPT_ROUNDS));
  }
}
