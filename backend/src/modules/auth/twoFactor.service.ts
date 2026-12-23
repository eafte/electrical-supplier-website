import speakeasy from "speakeasy";
import QRCode from "qrcode";
import crypto from "crypto";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import { AppError } from "../../middlewares/error.middleware";

/**
 * Two-Factor Authentication Service
 * Handles TOTP generation, verification, and backup codes
 */
export class TwoFactorService {
  /**
   * Generate a new TOTP secret for a user
   * @param email - User's email address
   * @returns Object with secret and otpauth URL
   */
  generateSecret(email: string): { secret: string; otpauth_url: string } {
    const secret = speakeasy.generateSecret({
      name: `${env.COMPANY_NAME} (${email})`,
      issuer: env.COMPANY_NAME,
      length: 32,
    });

    return {
      secret: secret.base32,
      otpauth_url: secret.otpauth_url || "",
    };
  }

  /**
   * Generate QR code data URL for TOTP setup
   * @param otpauthUrl - The otpauth:// URL
   * @returns Data URL for QR code image
   */
  async generateQRCode(otpauthUrl: string): Promise<string> {
    try {
      return await QRCode.toDataURL(otpauthUrl);
    } catch (error) {
      logger.error("Failed to generate QR code:", error);
      throw new AppError(500, "Failed to generate QR code for 2FA setup");
    }
  }

  /**
   * Verify a TOTP token
   * @param secret - User's TOTP secret (base32)
   * @param token - 6-digit token from authenticator app
   * @returns True if token is valid
   */
  verifyToken(secret: string, token: string): boolean {
    return speakeasy.totp.verify({
      secret,
      encoding: "base32",
      token,
      window: 2, // Allow 2 time steps before/after for clock drift
    });
  }

  /**
   * Generate backup codes for account recovery
   * @param count - Number of backup codes to generate (default: 10)
   * @returns Array of backup codes (format: XXXX-XXXX-XXXX)
   */
  generateBackupCodes(count: number = 10): string[] {
    const codes: string[] = [];

    for (let i = 0; i < count; i++) {
      // Generate 12 random characters (alphanumeric)
      const code = crypto.randomBytes(6).toString("hex").toUpperCase();
      // Format as XXXX-XXXX-XXXX
      const formatted = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
      codes.push(formatted);
    }

    return codes;
  }

  /**
   * Hash backup codes for secure storage
   * @param codes - Array of plain text backup codes
   * @returns JSON string of hashed codes
   */
  hashBackupCodes(codes: string[]): string {
    const hashedCodes = codes.map((code) =>
      crypto.createHash("sha256").update(code).digest("hex"),
    );
    return JSON.stringify(hashedCodes);
  }

  /**
   * Verify a backup code against stored hashed codes
   * @param code - Plain text backup code
   * @param hashedCodesJson - JSON string of hashed codes
   * @returns Index of used code if valid, -1 otherwise
   */
  verifyBackupCode(code: string, hashedCodesJson: string): number {
    try {
      const hashedCodes: string[] = JSON.parse(hashedCodesJson);
      const codeHash = crypto.createHash("sha256").update(code).digest("hex");

      return hashedCodes.indexOf(codeHash);
    } catch {
      return -1;
    }
  }

  /**
   * Remove a used backup code from the list
   * @param hashedCodesJson - JSON string of hashed codes
   * @param index - Index of the code to remove
   * @returns Updated JSON string with code removed
   */
  removeBackupCode(hashedCodesJson: string, index: number): string {
    try {
      const hashedCodes: string[] = JSON.parse(hashedCodesJson);
      hashedCodes.splice(index, 1);
      return JSON.stringify(hashedCodes);
    } catch {
      return hashedCodesJson;
    }
  }

  /**
   * Encrypt TOTP secret for database storage
   * @param secret - Plain text TOTP secret
   * @returns Encrypted secret
   */
  encryptSecret(secret: string): string {
    const key = Buffer.from(env.TWO_FACTOR_ENCRYPTION_KEY, "base64");
    if (key.length !== 32) throw new AppError(500, "Missing TWO_FACTOR_ENCRYPTION_KEY");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return ["v2", iv.toString("hex"), data.toString("hex"), cipher.getAuthTag().toString("hex")].join(":");
  }

  decryptSecret(encryptedSecret: string): string {
    try {
      if (!/^v2:[a-f0-9]{24}:(?:[a-f0-9]{2})+:[a-f0-9]{32}$/.test(encryptedSecret)) {
        throw new Error("Invalid or unmigrated 2FA record");
      }
      const [, iv, data, tag] = encryptedSecret.split(":");
      const key = Buffer.from(env.TWO_FACTOR_ENCRYPTION_KEY, "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
      decipher.setAuthTag(Buffer.from(tag, "hex"));
      return Buffer.concat([decipher.update(Buffer.from(data, "hex")), decipher.final()]).toString("utf8");
    } catch {
      throw new AppError(500, "Failed to decrypt 2FA secret - check encryption configuration");
    }
  }
}
