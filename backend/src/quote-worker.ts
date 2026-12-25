import { setTimeout as wait } from "node:timers/promises";
import { prisma } from "./config/db";
import { emailService } from "./utils/email.service";
import { logger } from "./utils/logger";

// A single outstanding SMTP operation per worker limits downstream concurrency.
// The lease exceeds the mail transport timeout. Delivery is at least once.
export async function deliverNext(now = new Date(), mail: Pick<typeof emailService, "sendQuoteNotification" | "sendQuoteConfirmation"> = emailService, quoteId?: string): Promise<boolean> {
  const job = await prisma.quoteDelivery.findFirst({
    where: { quoteId, failed: false, availableAt: { lte: now } },
    orderBy: { availableAt: "asc" },
    include: { quote: true },
  });
  if (!job) return false;

  const claim = await prisma.quoteDelivery.updateMany({
    where: { id: job.id, attempts: job.attempts, failed: false, availableAt: { lte: now } },
    data: { attempts: { increment: 1 }, availableAt: new Date(now.getTime() + 90000) },
  });
  if (claim.count !== 1) return false;

  const q = job.quote;
  const reference = "QR-" + q.createdAt.toISOString().slice(0, 10).replace(/-/g, "") + "-" + q.id.slice(0, 6).toUpperCase();
  const attempts = job.attempts + 1;
  const where = { id: job.id, attempts };
  let sent = false;
  try {
    if (job.recipient === "customer") {
      sent = await mail.sendQuoteConfirmation(q.email, reference);
    } else if (job.recipient === "admin") {
      sent = await mail.sendQuoteNotification({
        referenceNumber: reference, name: q.name, phone: q.phone, email: q.email,
        company: q.company || undefined, productName: q.productName || undefined,
        quantity: q.quantity || undefined, projectDetails: q.projectDetails || undefined,
      });
    }
  } catch {
    // Reschedule below without logging message content or addresses.
  }
  if (sent) {
    await prisma.quoteDelivery.deleteMany({ where });
  } else {
    await prisma.quoteDelivery.updateMany({
      where,
      data: { failed: attempts >= 6, availableAt: new Date(now.getTime() + 30000 * 2 ** Math.min(5, attempts - 1)) },
    });
    logger.warn("Quote delivery unsuccessful", { jobId: job.id, attempts });
  }
  return true;
}

async function runWorker() {
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    while (!stopping) {
      try {
        if (!await deliverNext()) await wait(1000);
      } catch {
        logger.warn("Quote queue unavailable");
        await wait(5000);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void runWorker();
