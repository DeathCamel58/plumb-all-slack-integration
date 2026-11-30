-- AlterTable
ALTER TABLE "GoogleAdsAssetCallValue" ADD COLUMN     "pendingAt" TIMESTAMP(3),
ADD COLUMN     "pendingVersion" INTEGER,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "GoogleAdsAssetCallVersion" (
    "callId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "transactionId" TEXT NOT NULL,
    "gclid" TEXT NOT NULL,
    "conversionDateTime" TEXT NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "uploadedAt" TIMESTAMP(3),
    "retractRequestedAt" TIMESTAMP(3) NOT NULL,
    "retractAfter" TIMESTAMP(3) NOT NULL,
    "retractedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GoogleAdsAssetCallVersion_pkey" PRIMARY KEY ("callId","version")
);

-- CreateIndex
CREATE INDEX "GoogleAdsAssetCallVersion_retractedAt_retractAfter_idx" ON "GoogleAdsAssetCallVersion"("retractedAt", "retractAfter");

