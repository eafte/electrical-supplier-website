import { Router } from "express";
import { upload, UploadController } from "../utils/upload.controller";
import { authMiddleware } from "../middlewares/auth.middleware";
import { env } from "../config/env";
import { capacityLimit } from "../middlewares/capacity";
import { uploadMetrics } from "../metrics";

const router = Router();
const uploadController = new UploadController();

// All upload routes require authentication
router.use(authMiddleware);
// Only authenticated callers can wait. Multer runs after admission.
router.use(capacityLimit(Number(process.env.UPLOAD_MAX_INFLIGHT ?? 16), uploadMetrics));

// Single file upload
router.post("/single", upload.single("file"), uploadController.uploadImage);

// Multiple files upload
router.post(
  "/multiple",
  upload.array("files", env.MAX_FILES_PER_UPLOAD),
  uploadController.uploadMultiple,
);

// Delete file
router.delete("/:type/:filename", uploadController.deleteFile);

export default router;
