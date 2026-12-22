/**
 * Upload Controller
 *
 * Secure file upload handling with multi-layer validation and storage support.
 *
 * **Security Pipeline:**
 * 1. Multer file size limit (10MB default)
 * 2. MIME type whitelist validation
 * 3. Server-generated temporary filename
 * 4. Magic byte verification (file-type library)
 * 5. Malware scanning (VirusTotal, ClamAV, or none)
 * 6. Storage upload (local, S3, or Cloudflare R2)
 *
 * **File Type Support:**
 * - Images: JPG, PNG, WebP, GIF (configurable via ALLOWED_IMAGE_TYPES)
 * - Documents: PDF (configurable via ALLOWED_DOC_TYPES)
 *
 * **Storage Providers:**
 * - local: Filesystem storage in UPLOAD_DIR
 * - s3: Amazon S3 compatible storage
 * - r2: Cloudflare R2 storage
 *
 * **Attack Prevention:**
 * - Double extension attacks: Extension derived from verified content
 * - Path traversal: Validated filenames under fixed directories
 * - MIME type spoofing: Magic byte verification with file-type
 * - Malware uploads: Optional VirusTotal/ClamAV scanning
 * - Zip bombs/large files: Multer size limit enforcement
 *
 * **Workflow:**
 * 1. Client uploads file to /api/upload endpoint
 * 2. Multer saves to temp location with size check
 * 3. MIME type filtered by whitelist
 * 4. Temporary UUID assigned
 * 5. Magic bytes verified (prevents MIME type spoofing)
 * 6. Malware scan performed (if configured)
 * 7. File uploaded to storage provider
 * 8. Temp file cleaned up
 * 9. URL returned to client
 *
 * @module UploadController
 */

import { Request, Response, NextFunction } from "express";
import multer from "multer";
import { randomUUID } from "crypto";
import { stagedPath, stagingDir } from "./upload-path";
import fs from "fs";
import { fileTypeFromFile } from "file-type";
import { env } from "../config/env";
import { AppError } from "../middlewares/error.middleware";
import { logger } from "./logger";
import { storageService } from "./storage.service";
import { malwareService } from "./malware.service";

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      const dir = stagingDir();
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    } catch (error) {
      cb(error as Error, "");
    }
  },
  filename: (_req, _file, cb) => cb(null, randomUUID()),
});

function cleanup(files: Express.Multer.File[]) {
  for (const file of files) {
    try {
      const target = stagedPath(file.filename);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch (error) {
      logger.error("Upload cleanup failed", error);
    }
  }
}

/**
 * Multer File Filter
 *
 * First-pass MIME type validation before file is saved.
 * Rejects disallowed file types immediately to save processing.
 *
 * **Allowed File Types:**
 * - Images: Configured via ALLOWED_IMAGE_TYPES (default: image/jpeg, image/png, image/webp, image/gif)
 * - Documents: application/pdf only
 *
 * **Note:**
 * This is not sufficient security alone - MIME types can be spoofed.
 * Magic byte verification happens after upload (see verifyFileType middleware).
 */
const fileFilter = (
  _req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback,
) => {
  const isImage = file.mimetype.startsWith("image/");
  const isDocument = file.mimetype === "application/pdf";

  if (isImage) {
    if (env.ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new AppError(
          400,
          `Invalid image type. Allowed types: ${env.ALLOWED_IMAGE_TYPES.join(", ")}`,
        ),
      );
    }
  } else if (isDocument) {
    if (env.ALLOWED_DOC_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new AppError(
          400,
          `Invalid document type. Allowed types: ${env.ALLOWED_DOC_TYPES.join(", ")}`,
        ),
      );
    }
  } else {
    cb(
      new AppError(400, "Invalid file type. Only images and PDFs are allowed."),
    );
  }
};

// Multer upload instance
export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.MAX_FILE_SIZE,
  },
});

// Upload controller
export class UploadController {
  async uploadImage(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.file) {
        throw new AppError(400, "No file uploaded");
      }

      // Magic-byte validation: verify actual file type
      const source = stagedPath(req.file.filename);
      const fileType = await fileTypeFromFile(source);

      if (!fileType) {
        throw new AppError(400, "Unable to verify file type");
      }

      const isValidImage = env.ALLOWED_IMAGE_TYPES.includes(fileType.mime);
      const isValidDoc = env.ALLOWED_DOC_TYPES.includes(fileType.mime);

      if (!isValidImage && !isValidDoc) {
        throw new AppError(
          400,
          `File type ${fileType.mime} not allowed. Allowed: ${[...env.ALLOWED_IMAGE_TYPES, ...env.ALLOWED_DOC_TYPES].join(", ")}`,
        );
      }

      // Malware scan
      const scanResult = await malwareService.scanFile(source);

      if (!scanResult.clean) {
        logger.security({
          type: "upload",
          action: "malware_detected",
          details: {
            filename: req.file.originalname,
            threats: scanResult.threats,
            provider: scanResult.provider,
          },
        });
        throw new AppError(
          400,
          "File failed security scan: potential threat detected",
        );
      }

      // Upload to storage (local, S3, or R2)
      const subfolder = fileType.mime.startsWith("image/")
        ? "images"
        : "documents";
      const uploadResult = await storageService.upload(source, {
        filename: `${req.file.filename}.${fileType.ext}`,
        mimetype: fileType.mime,
        subfolder,
      });

      res.json({
        success: true,
        data: {
          filename: uploadResult.key.split("/").pop(),
          originalname: req.file.originalname,
          mimetype: uploadResult.mimetype,
          size: uploadResult.size,
          url: uploadResult.url,
          key: uploadResult.key,
        },
      });
    } catch (error) {
      if (req.file) cleanup([req.file]);
      next(error);
    }
  }

  async uploadMultiple(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.files || !Array.isArray(req.files) || req.files.length === 0) {
        throw new AppError(400, "No files uploaded");
      }

      // Validate all files with magic-byte detection and malware scanning
      const pending = [];
      for (const file of req.files) {
        const source = stagedPath(file.filename);
        const fileType = await fileTypeFromFile(source);

        if (!fileType) {
          // Clean up all uploaded files if validation fails
          throw new AppError(
            400,
            `Unable to verify file type for ${file.originalname}`,
          );
        }

        const isValidImage = env.ALLOWED_IMAGE_TYPES.includes(fileType.mime);
        const isValidDoc = env.ALLOWED_DOC_TYPES.includes(fileType.mime);

        if (!isValidImage && !isValidDoc) {
          throw new AppError(
            400,
            `File type ${fileType.mime} not allowed for ${file.originalname}`,
          );
        }

        // Malware scan
        const scanResult = await malwareService.scanFile(source);

        if (!scanResult.clean) {
          logger.security({
            type: "upload",
            action: "malware_detected",
            details: {
              filename: file.originalname,
              threats: scanResult.threats,
              provider: scanResult.provider,
            },
          });
          throw new AppError(
            400,
            `File ${file.originalname} failed security scan`,
          );
        }

        pending.push({ file, source, fileType });
      }

      const validatedFiles = [];
      for (const { file, source, fileType } of pending) {
        const subfolder = fileType.mime.startsWith("image/")
          ? "images"
          : "documents";
        const uploadResult = await storageService.upload(source, {
          filename: `${file.filename}.${fileType.ext}`,
          mimetype: fileType.mime,
          subfolder,
        });

        validatedFiles.push({
          filename: uploadResult.key.split("/").pop(),
          originalname: file.originalname,
          mimetype: uploadResult.mimetype,
          size: uploadResult.size,
          url: uploadResult.url,
          key: uploadResult.key,
        });
      }

      res.json({
        success: true,
        data: validatedFiles,
      });
    } catch (error) {
      if (Array.isArray(req.files)) cleanup(req.files);
      next(error);
    }
  }

  async deleteFile(req: Request, res: Response, next: NextFunction) {
    try {
      const { filename, type } = req.params;

      // Whitelist type to prevent directory traversal
      if (type !== "images" && type !== "documents") {
        throw new AppError(
          400,
          'Invalid file type. Must be "images" or "documents"',
        );
      }

      // Sanitize filename: reject any path separators or traversal attempts
      if (
        !filename ||
        filename.includes("/") ||
        filename.includes("\\") ||
        filename.includes("..") ||
        filename.includes("%2f") ||
        filename.includes("%2F") ||
        filename.includes("%5c") ||
        filename.includes("%5C")
      ) {
        throw new AppError(400, "Invalid filename");
      }

      const key = `${type}/${filename}`;

      // Check if file exists
      const exists = await storageService.exists(key);
      if (!exists) {
        throw new AppError(404, "File not found");
      }

      // Delete from storage
      await storageService.delete(key);

      res.json({
        success: true,
        message: "File deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  }
}
