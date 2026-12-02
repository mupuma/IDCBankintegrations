export async function register() {
  // Skip during `next build` — DB may not be available in CI/build environments
  if (process.env.NEXT_PHASE === 'phase-production-build') {
    return;
  }

  // Keep the import itself inside a positive runtime guard so the Edge
  // compilation can eliminate Node-only database dependencies.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installHttpLogging } = require('../shared/http-logging');
    const { storeRequestActivity } = await import('./app/lib/requestActivity');
    installHttpLogging('banks-portal', { activityOnly: true, persistActivity: (entries: Parameters<typeof storeRequestActivity>[1]) =>
      storeRequestActivity('Portal', entries) });
    const { connectDatabase } = await import('./app/lib/db');
    await connectDatabase();
    const { startScheduledPortalDispatch } = await import('./app/lib/scheduledPortalDispatch');
    startScheduledPortalDispatch();
    const { startApprovalNotifications } = await import('./app/lib/approvalNotifications');
    startApprovalNotifications();
  }
}
