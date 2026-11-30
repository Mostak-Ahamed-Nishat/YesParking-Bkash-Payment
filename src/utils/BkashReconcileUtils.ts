import { CronJob } from 'cron';
import BkashPaymentService from '../api/v2/services/BkashPaymentService';
import bkashConfig from '../config/bkash';
import { logger } from '../lib/logger';

/**
 * bKash safety net (bKash has no server-to-server notification):
 * completes payments whose callback never ran, expires unpaid ones, retries failed booking actions.
 * Safe with several instances: every record is claimed atomically.
 */
const startReconcileCron = (): CronJob => {
  // P5-T8: a tick still running when the next one fires is skipped
  let isRunning = false;

  return new CronJob(bkashConfig.reconcileCron, async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const summary = await BkashPaymentService.reconcile();
      const { reconciled, unresolved, expired, applyRetried, applyExhausted } = summary;
      // P5-T9: log only ticks that did something
      if (reconciled.success + reconciled.failed + reconciled.pending + unresolved + expired + applyRetried + applyExhausted > 0) {
        logger.info(summary, '[bkash] reconcile tick');
      }
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.message : String(error) }, '[bkash] reconcile tick failed');
    } finally {
      isRunning = false;
    }
  });
};

export const bkashReconcile = startReconcileCron();
bkashReconcile.start();
