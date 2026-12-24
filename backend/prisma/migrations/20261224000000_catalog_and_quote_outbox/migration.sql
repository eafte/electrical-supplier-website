CREATE INDEX "products_isActive_isFeatured_createdAt_id_idx" ON "products"("isActive", "isFeatured", "createdAt", "id");
CREATE TABLE "quote_deliveries" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "quoteId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failed" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "quote_deliveries_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "quote_requests" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "quote_deliveries_quoteId_recipient_key" ON "quote_deliveries"("quoteId", "recipient");
CREATE INDEX "quote_deliveries_failed_availableAt_idx" ON "quote_deliveries"("failed", "availableAt");
