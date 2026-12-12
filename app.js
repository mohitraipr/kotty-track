// app.js

const express = require('express');
// Every ExcelJS export writes real IST dates instead of text (utils/excelDates.js).
require('./utils/excelDates').installExcelJsDatePatch();
const session = require('express-session');
const flash = require('connect-flash');
const path = require('path');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

// Load environment variables
// In Cloud Run, env vars are injected directly via --set-env-vars and --set-secrets
// For local development, use secure-env with encrypted .env.enc file
if (process.env.K_SERVICE || process.env.NODE_ENV === 'production') {
    // Running in Cloud Run or production - use process.env directly
    global.env = process.env;
    console.log('Running in Cloud Run mode - using process.env');
} else {
    // Local development - use secure-env
    const secureEnv = require('secure-env');
    global.env = secureEnv({ secret: 'mySecretPassword' });
    console.log('Running in local mode - using secure-env');
}

const { markSessionActivity } = require('./middlewares/sessionActivity');

// Ensure the application runs in IST regardless of server settings
process.env.TZ = 'Asia/Kolkata';

const app = express();

// Trust the ALB proxy so that Express correctly identifies the protocol
app.set('trust proxy', true);

// Rate limiting for security
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1000, // 1000 requests per 15 min per IP
    message: 'Too many requests, please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: (req) => {
        // Use X-Forwarded-For header (Cloud Run sets this)
        return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
    },
});

// Apply general rate limit to all requests
app.use(generalLimiter);

// Middleware to redirect HTTP requests to HTTPS
/*app.use((req, res, next) => {
    // req.secure is set correctly because of trust proxy
    if (!req.secure) {
        return res.redirect('https://' + req.headers.host + req.url);
    }
    next();
});
*/
// Middleware
// Increase body size limits to handle large JSON and form payloads
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.json({ limit: '10mb' }));

// CORS configuration for returns API (accessed from Shopify store)
app.use('/returns/api', cors({
    origin: function(origin, callback) {
        // Allow requests with no origin (like mobile apps or curl requests)
        if (!origin) return callback(null, true);

        // Allowed origins
        const allowedOrigins = [
            'https://kotty.in',
            'https://www.kotty.in',
            'http://localhost:3000'
        ];

        // Check if origin is in allowed list or is a Shopify domain
        if (allowedOrigins.includes(origin) ||
            origin.endsWith('.myshopify.com') ||
            origin.includes('shopify')) {
            return callback(null, true);
        }

        // For development/testing, also allow the origin
        console.log('CORS request from origin:', origin);
        return callback(null, true); // Allow all origins for public return form
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization']
}));

// Session Configuration
// FE-5: sessions live in MySQL (shared across Cloud Run instances / restarts) instead of
// the default in-process MemoryStore, which caused intermittent logouts whenever a request
// hit a different instance or an instance recycled.
const { pool } = require('./config/db');
const MySQLStore = require('express-mysql-session')(session);

// Must match cookie.maxAge below so the store row and the cookie expire together.
const SESSION_TTL_MS = 1000 * 60 * 60 * 24;

const sessionStore = new MySQLStore({
    createDatabaseTable: true, // auto-create the `sessions` table on first boot
    schema: { tableName: 'sessions' },
    clearExpired: true,
    checkExpirationInterval: 15 * 60 * 1000, // sweep expired rows every 15 minutes
    expiration: SESSION_TTL_MS
}, pool); // reuse the existing mysql2/promise pool (same Cloud SQL socket/env config)

// The store connects lazily via the shared pool; if table creation fails at boot the app
// must still start (reads/writes will retry per-request), so log instead of crashing.
sessionStore.onReady()
    .then(() => console.log('Session store ready (MySQL `sessions` table)'))
    .catch((err) => console.error('Session store init error (app continues, sessions handled lazily):', err.message));

const sessionSecret = global.env.SESSION_SECRET;
if (!sessionSecret && process.env.NODE_ENV === 'production') {
    console.error('CRITICAL: SESSION_SECRET must be set in production!');
    process.exit(1);
}

// Detect production environment (Cloud Run sets K_SERVICE)
const isProduction = !!(process.env.K_SERVICE || process.env.NODE_ENV === 'production');

app.use(session({
    // '__session' is the ONLY cookie Firebase Hosting's CDN forwards to a rewritten
    // Cloud Run backend — erpkotty.in is served through it (LB retired 2026-07).
    // Renaming logs every user out exactly once at deploy. Do not change it back.
    name: '__session',
    secret: sessionSecret || 'dev-only-secret-not-for-production',
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    rolling: true, // refresh expiry on each request so active users are not logged out unexpectedly
    cookie: {
        secure: isProduction, // Use secure cookies in Cloud Run
        httpOnly: true,
        maxAge: 1000 * 60 * 60 * 24,
        sameSite: 'lax' // CSRF protection
    }
}));

app.use(flash());

// Set EJS as the templating engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// HTML pages must never be cached: floor tabs stay open for days, and a
// browser serving a stale page after a deploy posts outdated payloads to new
// endpoints (seen live: washing-in completes failing with index size labels).
// Static assets below keep their default caching — this only touches renders.
app.use((req, res, next) => {
  const render = res.render;
  res.render = function (...args) {
    res.set('Cache-Control', 'no-store, must-revalidate');
    return render.apply(res, args);
  };
  next();
});

// Serve Static Files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
app.use('/public', express.static(path.join(__dirname, 'public')));
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Global Variables for Views
app.use((req, res, next) => {
    res.locals.error = req.flash('error');
    res.locals.success = req.flash('success');
    res.locals.vapidPublicKey = global.env.VAPID_PUBLIC_KEY || '';
    next();
});

// Track session activity for usage analytics
app.use(markSessionActivity);

// Track feature usage for analytics dashboard
const { usageTrackerMiddleware } = require('./middlewares/usageTracker');
app.use(usageTrackerMiddleware);

// Import Routes
const authRoutes = require('./routes/authRoutes');
const launcherRoutes = require('./routes/launcherRoutes');
const adminUserRolesRoutes = require('./routes/adminUserRolesRoutes');
const returnChallanRoutes = require('./routes/returnChallanRoutes');
const adminRoutes = require('./routes/adminRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const operatorRoutes = require('./routes/operatorRoutes');
const fabricManagerRoutes = require('./routes/fabricManagerRoutes'); // Import Fabric Manager Routes
const cuttingManagerRoutes = require('./routes/cuttingManagerRoutes');
const manualLotRoutes = require('./routes/manualLotRoutes');
const departmentRoutes = require('./routes/departmentRoutes');
const stitchingRoutes = require('./routes/stitchingRoutes');
const finishingRoutes = require('./routes/finishingRoutes');
const washingRoutes = require('./routes/washingRoutes');
const searchRoutes = require('./routes/searchRoutes');
const assigntowashingRoutes = require('./routes/assigntowashingRoutes');
const bulkUploadRoutes = require('./routes/bulkUploadRoutes');
const jeansAssemblyRoutes = require('./routes/jeansAssemblyRoutes.js');
const editCuttingLotRoutes = require("./routes/editcuttinglots.js");
const editWashingAssignmentsRoutes = require('./routes/editWashingAssignments');
const washingIN = require('./routes/washingInRoutes');
const catalogR = require('./routes/catalogupload');
const storeAdminRoutes = require('./routes/storeAdminRoutes');
const stagePaymentRoutes = require('./routes/stagePaymentRoutes');
const cuttingAnalysisRoutes = require('./routes/cuttingAnalysisRoutes');

const inventoryRoutes = require('./routes/inventoryRoutes');
const departmentMgmtRoutes = require('./routes/departmentMgmtRoutes');
const employeeRoutes = require('./routes/employeeRoutes');
const dihariRoutes = require('./routes/dihadiRoutes');
const operatorEmployeeRoutes = require('./routes/operatorEmployeeRoutes');
const flipkartReturnRoutes = require('./routes/flipkartReturnRoutes');
const flipkartIssueStatusRoutes = require('./routes/flipkartIssueStatusRoutes');
const inventoryOpsRoutes = require('./routes/inventoryOpsRoutes');
const productionManagerRoutes = require('./routes/productionManagerRoutes');
const skuRoutes = require('./routes/skuRoutes');
const purchaseRoutes = require('./routes/purchaseRoutes');
const apiAuthRoutes = require('./routes/apiAuthRoutes');
const apiRoutes = require('./routes/apiRoutes');
const productionApiRoutes = require('./routes/productionApiRoutes');
const easyecomApiRoutes = require('./routes/easyecomapi');
const easyecomUiRoutes = require('./routes/easyecomRoutes');
const featuresRoutes = require('./routes/featuresRoutes');
const indentRoutes = require('./routes/indentRoutes');
const poCreatorRoutes = require('./routes/poCreatorRoutes');
const nowiPoRoutes = require('./routes/nowiPoRoutes');
const vendorFilesRoutes = require('./routes/vendorFilesRoutes');
const videoFinderRoutes = require('./routes/videoFinderRoutes');
const mailManagerRoutes = require('./routes/mailManagerRoutes');
const poAdminRoutes = require('./routes/poAdminRoutes');
const poAdminApiRoutes = require('./routes/poAdminApiRoutes');
const returnRoutes = require('./routes/returnRoutes');
const healthRoutes = require('./routes/healthRoutes');
const accountsPaymentRoutes = require('./routes/accountsPaymentRoutes');
const returnGrnRoutes = require('./routes/returnGrnRoutes');

// Use Routes
// Health check for Cloud Run (must be before auth middleware)
app.use('/health', healthRoutes);

// Self-healing nightly EasyEcom pull (catch-up on traffic). The first request seen
// after the 02:30 IST cutoff claims the day's run and fires a self-call to the
// secret-gated synchronous endpoint below. Both no-op unless PM_PULL_ENABLED=1.
// Mounted before auth: the endpoint authenticates via the x-cron-secret header.
const { catchupMiddleware, internalRunPullHandler } = require('./utils/catchupPull');
app.post('/internal/run-pull', internalRunPullHandler);

// Async PIC-size report jobs (same self-call pattern as the pull worker above):
// the download route creates a job and fires this secret-gated endpoint, which
// awaits the report build so Cloud Run keeps CPU allocated for the duration.
const { internalRunJobHandler } = require('./utils/picReportJobs');
app.post('/internal/run-pic-report-job', internalRunJobHandler);

// QC-Capture extension ingestion — token-auth (no session). Mounted before catchupMiddleware
// and the session-gated routes so any Cloud Run instance can serve it. See docs/plans/01.
const qcExtensionRoutes = require('./routes/qcExtensionRoutes');
app.use('/ext/qc', qcExtensionRoutes.router);

app.use(catchupMiddleware);

app.use('/', authRoutes);
app.use('/', launcherRoutes);                       // /launcher + /switch-role
app.use('/my-lots', require('./routes/myLotsRoutes'));
app.use('/operator/lot-tat', require('./routes/operatorLotTatRoutes'));
app.use('/operator/lot-journey', require('./routes/lotJourneyRoutes'));
app.use('/lot-view', require('./routes/lotViewerRoutes'));  // lotviewers role (read-only)
app.use('/operator/ai', require('./routes/aiAnalystRoutes'));
app.use('/operator/lot-admin', require('./routes/lotAdminRoutes'));
app.use('/admin/user-roles', adminUserRolesRoutes); // mohitOperator-only
app.use('/return-challan', returnChallanRoutes);    // returnchallan role
app.use('/admin', adminRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/operator', operatorRoutes);
app.use('/fabric-manager', fabricManagerRoutes); // Use Fabric Manager Routes
app.use('/cutting-manager', cuttingManagerRoutes);
app.use('/manual-lot', manualLotRoutes);
app.use('/department', departmentRoutes);
app.use('/stitchingdashboard', stitchingRoutes);
app.use('/finishingdashboard/ee-po', require('./routes/eeDispatchRoutes'));
app.use('/finishingdashboard', finishingRoutes);
app.use('/washingdashboard', washingRoutes);
app.use('/', searchRoutes);
app.use('/assign-to-washing', assigntowashingRoutes);
app.use('/jeansassemblydashboard', jeansAssemblyRoutes);
app.use('/operator/payments', stagePaymentRoutes);
app.use('/payments', stagePaymentRoutes);
app.use('/accounts/payments', accountsPaymentRoutes);
app.use('/cutting-analysis', cuttingAnalysisRoutes);
app.use("/operator", editCuttingLotRoutes);
app.use('/operator', editWashingAssignmentsRoutes);
app.use('/operator', require('./routes/correctStageApproval'));
app.use('/operator', departmentMgmtRoutes);
app.use('/operator', operatorEmployeeRoutes);
app.use('/', bulkUploadRoutes);
app.use('/washingin', washingIN);
app.use('/catalogupload', catalogR);
app.use('/inventory', inventoryRoutes);
app.use('/store-admin', storeAdminRoutes);
app.use('/supervisor', employeeRoutes);
app.use('/', dihariRoutes);
app.use('/flipkart', flipkartReturnRoutes);
app.use('/flipkart', flipkartIssueStatusRoutes);
app.use('/inventory-ops', inventoryOpsRoutes);
app.use('/pm', productionManagerRoutes);
app.use('/purchase', purchaseRoutes);
const accountsChallanRoutes = require('./routes/accountsChallanRoutes');
app.use('/accounts-challan', accountsChallanRoutes);
app.use('/', skuRoutes);
app.use('/api', apiAuthRoutes);
app.use('/api', apiRoutes);
app.use('/api', productionApiRoutes);
app.use('/api/easyecom', easyecomApiRoutes);
app.use('/easyecom', easyecomUiRoutes);
app.use('/', featuresRoutes);
app.use('/indent', indentRoutes);
app.use('/tasks', require('./routes/taskRoutes'));   // mohitteam: personal to-dos + task assignment
app.use('/qc', require('./routes/qcDashboardRoutes')); // admin + jitrgp: QC passes dashboard (React island)
app.use('/po-creator', poCreatorRoutes);
app.use('/nowi-po', nowiPoRoutes);
app.use('/vendor-files', vendorFilesRoutes);
app.use('/video-finder', videoFinderRoutes);
app.use('/mail-manager', mailManagerRoutes);
app.use('/po-admin', poAdminRoutes);
app.use('/api/po-admin', poAdminApiRoutes);
app.use('/returns', returnRoutes);
app.use('/return-grn', returnGrnRoutes);

// (config/db pool is already required near the session setup at the top of this file)

// Start scheduled jobs (Ajio recon, mail auto-reply, EasyEcom pull worker, etc.)
const { startCronJobs } = require('./utils/scheduler');
startCronJobs();

// Manual trigger + stats for the Ajio recon cron (admin only)
const ajioReconRoutes = require('./routes/ajioReconRoutes');
app.use('/admin/ajio-recon', ajioReconRoutes);

// VMS (AWB Video Recorder)
const vmsRoutes = require('./routes/vmsRoutes');
app.use('/vms', vmsRoutes);

// VMS status report
const vmsReportRoutes = require('./routes/vmsReportRoutes');
app.use('/vms-report', vmsReportRoutes);

// Mail auto-reply (admin manual trigger + stats)
const mailAutoReplyRoutes = require('./routes/mailAutoReplyRoutes');
app.use('/admin/mail-auto-reply', mailAutoReplyRoutes);

// VMS Operator (AWB upload + mail/video dashboards)
const vmsOperatorRoutes = require('./routes/vmsOperatorRoutes');
app.use('/vms-operator', vmsOperatorRoutes);

// Home Route
app.get('/', (req, res) => {
    res.redirect('/login');
});

// TEMP DIAGNOSTIC — remove after redirect-loop is fixed
app.get('/whoami', (req, res) => {
    res.json({
        hasSession: !!req.session,
        hasUser: !!(req.session && req.session.user),
        user: req.session?.user || null,
        url: req.originalUrl,
    });
});

const challanDashboardRoutes = require('./routes/challanDashboardRoutes');
app.use('/challandashboard', challanDashboardRoutes);

const productLinksRoutes = require('./routes/productLinksRoutes');
app.use('/product-links', productLinksRoutes);

// Tech role: URL directory + route/role diagnostics. Mounted after every other
// route module on purpose — it enumerates app._router.stack, so anything
// mounted below this point would be missing from the directory it renders.
app.use('/tech', require('./routes/techRoutes'));

app.get('/test', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Test Page</title>
            <!-- Google tag (gtag.js) -->
            <script async src="https://www.googletagmanager.com/gtag/js?id=G-W7PQ6S37K5"></script>
            <script>
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', 'G-W7PQ6S37K5');
            </script>
        </head>
        <body>
            <h1>Test Completed</h1>
        </body>
        </html>
    `);
});

// 404 Handler
app.use((req, res) => {
    res.status(404).send('404 Not Found');
});

// Start Server (ALB terminates SSL; your app listens over HTTP)
// Cloud Run sets process.env.PORT, global.env is for secure-env
const PORT = process.env.PORT || global.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});



