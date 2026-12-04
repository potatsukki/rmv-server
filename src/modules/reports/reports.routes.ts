import { Router } from 'express';
import * as ctrl from './reports.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { authorize } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { Role } from '../../utils/constants.js';
import { revenueReportQuerySchema } from './reports.validation.js';

const router = Router();

// Dashboard summary is available to all authenticated users
router.get(
  '/dashboard',
  authenticate,
  ctrl.getDashboardSummary,
);

router.get(
  '/revenue',
  authenticate,
  authorize(Role.ADMIN, Role.CASHIER),
  ctrl.getRevenueReport,
);

// Revenue Report (2026-12-04): Admin + Cashier only; verified payments from dateFrom to dateTo, grouped by groupBy.
router.get(
  '/revenue-report',
  authenticate,
  authorize(Role.ADMIN, Role.CASHIER),
  validate(revenueReportQuerySchema, 'query'),
  ctrl.getRevenueReportOverview,
);

router.get(
  '/revenue-report/pdf',
  authenticate,
  authorize(Role.ADMIN, Role.CASHIER),
  validate(revenueReportQuerySchema, 'query'),
  ctrl.downloadRevenueReportPdf,
);

router.get(
  '/payment-stages',
  authenticate,
  authorize(Role.ADMIN, Role.CASHIER),
  ctrl.getPaymentStageReport,
);

router.get(
  '/outstanding',
  authenticate,
  authorize(Role.ADMIN, Role.CASHIER),
  ctrl.getOutstandingReport,
);

router.get(
  '/pipeline',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.getProjectPipelineReport,
);

router.get(
  '/workload',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.getWorkloadReport,
);

router.get(
  '/conversion',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.getConversionReport,
);

router.get(
  '/audit-logs',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.getAuditLogs,
);

router.get(
  '/lifecycle-mismatch-hotspots',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.getLifecycleMismatchHotspots,
);

router.post(
  '/lifecycle-mismatch-hotspots/acknowledge',
  authenticate,
  authorize(Role.ADMIN),
  ctrl.acknowledgeLifecycleMismatchHotspot,
);

export default router;
