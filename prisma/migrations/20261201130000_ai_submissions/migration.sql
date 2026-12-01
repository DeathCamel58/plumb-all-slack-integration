-- CreateTable
CREATE TABLE "AiSubmission" (
    "uniqueId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "channelId" TEXT,
    "threadTs" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiSubmission_pkey" PRIMARY KEY ("uniqueId")
);
