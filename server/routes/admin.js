import express from 'express';
import { 
  getSystemStats, 
  listTenants, 
  getSystemHealth, 
  getSubscriptions,
  getReferralRegistry,
  getPendingSubscriptionPayments,
  approveSubscriptionPayment,
  rejectSubscriptionPayment,
  sendSubscriptionStkPrompt,
  verifyAdminSubscriptionPayment,
  impersonateUser,
  getUsers,
  deleteUser,
  getSessions,
  terminateSession,
  getUserActivity,
  getUserFinancialValue,
  upgradePlan,
  suspendTenant,
  activateTenant,
  deleteTenant,
  updateTenant,
  getActivityLogs,
  resolveAllTickets,
  getSettings,
  updateSettings,
  getSchedules,
  runReportQuery,
  getGlobalTransactions,
  getTransactionDetails,
  listPlatformReviews,
  updatePlatformReviewStatus,
  registerTenant,
  getPayouts,
  markPayoutPaid,
  updatePayoutStatus,
  updateReferralPayoutStatus,
  updateTenantPayoutAccount,
  listNewPayouts,
  getVaultStats,
  testB2C,
  extendSubscriptionDays,
  downloadDatabaseBackup,
  restoreDatabaseBackup,
  getMedia,
  uploadMedia,
  updateMedia,
  assignMediaProvider,
  deleteMedia,
  bulkDeleteMedia,
  getCloudBackupOverview,
  triggerCloudBackup,
  clearTableData,
  deleteRecord,
  getSystemNotifications,
  deleteSystemNotification
} from '../controllers/admin.js';

import { authenticate, requireAdmin } from '../middleware/auth.js';
import { exportPlatformReport } from '../controllers/exportReport.js';

const router = express.Router();

router.use(authenticate);
router.use(requireAdmin);

router.post('/data/clear-table', clearTableData);
router.post('/data/delete-record', deleteRecord);
router.get('/backup/db', downloadDatabaseBackup);
router.post('/backup/restore', restoreDatabaseBackup);
router.get('/backup/cloud-status', getCloudBackupOverview);
router.post('/backup/cloud-trigger', triggerCloudBackup);
router.get('/stats', getSystemStats);
router.get('/tenants', listTenants);
router.put('/tenants/:id/upgrade', upgradePlan);
router.put('/tenants/:id/plan', upgradePlan);
router.post('/tenants/:id/extend-days', extendSubscriptionDays);
router.put('/tenants/:id/extend', extendSubscriptionDays);
router.post('/tenants/:id/extend', extendSubscriptionDays);
router.post('/tenants/:id/extend-plan', extendSubscriptionDays);
router.put('/tenants/:id/suspend', suspendTenant);
router.put('/tenants/:id/activate', activateTenant);
router.delete('/tenants/:id', deleteTenant);
router.put('/tenants/:id', updateTenant);
router.post('/tenants', registerTenant);
router.put('/tenants/:id/payout-account', updateTenantPayoutAccount);

router.get('/health', getSystemHealth);
router.get('/subscriptions', getSubscriptions);
router.get('/subscriptions/referrers', getReferralRegistry);
router.get('/subscriptions/pending-payments', getPendingSubscriptionPayments);
router.post('/subscriptions/payments/:paymentId/approve', approveSubscriptionPayment);
router.post('/subscriptions/payments/:paymentId/reject', rejectSubscriptionPayment);
router.get('/subscriptions/payments/:paymentId/verify', verifyAdminSubscriptionPayment);
router.post('/tenants/:id/stk-prompt', sendSubscriptionStkPrompt);
router.get('/activity', getActivityLogs);
router.post('/tickets/resolve-all', resolveAllTickets);
router.get('/settings', getSettings);
router.post('/settings', updateSettings);
router.put('/settings', updateSettings);

router.get('/schedules', getSchedules);
router.post('/reports/query', runReportQuery);
router.get('/reports/export', exportPlatformReport);
router.get('/transactions', getGlobalTransactions);
router.get('/transactions/:id', getTransactionDetails);

router.get('/payouts', getPayouts);
router.post('/payouts/:tenantId/mark-paid', markPayoutPaid);
router.patch('/payouts/:payoutId/status', updatePayoutStatus);
router.patch('/referrals/:tenantId/payout-status', updateReferralPayoutStatus);
router.get('/payouts/records', listNewPayouts);
router.get('/finance/vault', getVaultStats);
router.post('/test-b2c', testB2C);

router.get('/users', getUsers);
router.delete('/users/:id', deleteUser);
router.get('/users/:id/activity', getUserActivity);
router.get('/users/:id/value', getUserFinancialValue);
router.get('/tenants/:id/value', getUserFinancialValue);
router.post('/users/:id/impersonate', impersonateUser);

router.get('/sessions', getSessions);
router.put('/sessions/:id/terminate', terminateSession);

router.get('/reviews', listPlatformReviews);
router.patch('/reviews/:id', updatePlatformReviewStatus);

router.get('/notifications', getSystemNotifications);
router.delete('/notifications/:id', deleteSystemNotification);

router.get('/media', getMedia);
router.post('/media/upload', uploadMedia);
router.put('/media/update', updateMedia);
router.post('/media/assign', assignMediaProvider);
router.post('/media/delete', deleteMedia);
router.post('/media/bulk-delete', bulkDeleteMedia);

export default router;
