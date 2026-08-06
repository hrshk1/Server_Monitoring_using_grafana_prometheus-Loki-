const express = require('express');
const client = require('prom-client'); // Prometheus client library
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 8000;

// Ensure logs directory exists for Promtail to scrape
const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}
const logFilePath = path.join(logDir, 'app.log');

/**
 * Structured Logger helper function.
 * Writes JSON formatted logs to console and log file for Promtail / Loki ingestion.
 * 
 * @param {string} level - Log level ('info', 'warn', 'error')
 * @param {string} message - Human-readable log message
 * @param {object} metadata - Additional context parameters (route, status, latency)
 */
function logMessage(level, message, metadata = {}) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...metadata
  };
  const jsonLog = JSON.stringify(logEntry);
  
  // Output to standard console
  console.log(jsonLog);
  
  // Append to log file for Promtail scraping
  fs.appendFileSync(logFilePath, jsonLog + '\n');
}

// ============================================================================
// PROMETHEUS METRICS SETUP
// ============================================================================

// 1. Collect default Node.js runtime & OS metrics (CPU usage, Memory, Event Loop delay)
client.collectDefaultMetrics({ register: client.register });

// 2. Custom Counter Metric: Tracks total number of HTTP requests
// Labels allow filtering by HTTP method, route path, and response status code
const httpRequestCounter = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests processed by the server',
  labelNames: ['method', 'route', 'status_code']
});

// 3. Custom Histogram Metric: Measures request duration / latency in seconds
// Buckets define upper bounds for latency estimation (e.g. 50ms, 100ms, 300ms, 500ms, 1s, 2s, 3s, 5s)
const httpRequestDurationHistogram = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 2, 3, 5]
});

// ============================================================================
// MIDDLEWARE
// ============================================================================
app.use(express.json());

/**
 * Observability & Telemetry Middleware.
 * Intercepts every incoming request to measure execution time and count metrics automatically.
 */
app.use((req, res, next) => {
  // Ignore telemetry metrics endpoint itself to avoid self-scraping metric skew
  if (req.path === '/metrics') {
    return next();
  }

  const startHrTime = process.hrtime();

  // Listen for response completion event
  res.on('finish', () => {
    // Calculate precise high-resolution elapsed time in seconds
    const [seconds, nanoseconds] = process.hrtime(startHrTime);
    const durationInSeconds = seconds + nanoseconds / 1e9;

    // Use normalized route pattern path or raw path
    const routePath = req.route ? req.route.path : req.path;

    const labels = {
      method: req.method,
      route: routePath,
      status_code: res.statusCode.toString()
    };

    // Increment request counter
    httpRequestCounter.inc(labels);

    // Observe response time histogram
    httpRequestDurationHistogram.observe(labels, durationInSeconds);

    // Log request completion as structured JSON for Loki
    const logLevel = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logMessage(logLevel, `HTTP ${req.method} ${req.url} completed`, {
      method: req.method,
      path: req.url,
      statusCode: res.statusCode,
      durationMs: Math.round(durationInSeconds * 1000)
    });
  });

  next();
});

// ============================================================================
// HELPER UTILITIES
// ============================================================================
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getRandomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

// ============================================================================
// ROUTES
// ============================================================================

/**
 * Prometheus Metrics Exporter Endpoint.
 * Prometheus server will periodically scrape this endpoint to collect system & custom metrics.
 */
app.get('/metrics', async (req, res) => {
  res.setHeader('Content-Type', client.register.contentType);
  const metrics = await client.register.metrics();
  res.send(metrics);
});

/**
 * 1. Home Route ('/') - Fast, reliable response
 */
app.get('/', (req, res) => {
  res.json({
    status: 'success',
    message: 'Welcome to the Express Observability Mock Server!',
    endpoints: {
      metrics: 'GET /metrics',
      home: 'GET /',
      slow: 'ALL /slow',
      heavy: 'GET /heavy',
      createData: 'POST /api/data'
    }
  });
});

/**
 * 2. Slow / Simulation Route ('/slow')
 * Simulates dynamic latency (50ms - 3500ms) and random HTTP status responses (200, 400, 429, 500, 503).
 */
app.all('/slow', async (req, res) => {
  const isSlow = Math.random() < 0.4;
  const simulatedDelayMs = isSlow ? getRandomInt(1000, 3500) : getRandomInt(50, 300);

  await delay(simulatedDelayMs);

  const isError = Math.random() < 0.3;
  if (isError) {
    const errorTypes = [
      { status: 500, error: 'Internal Server Error', detail: 'Database connection pool exhausted.' },
      { status: 503, error: 'Service Unavailable', detail: 'Upstream service timeout.' },
      { status: 400, error: 'Bad Request', detail: 'Invalid or missing payload parameters.' },
      { status: 429, error: 'Too Many Requests', detail: 'Rate limit quota exceeded.' }
    ];
    const selectedError = errorTypes[Math.floor(Math.random() * errorTypes.length)];

    return res.status(selectedError.status).json({
      status: 'error',
      statusCode: selectedError.status,
      error: selectedError.error,
      detail: selectedError.detail,
      simulatedLatencyMs: simulatedDelayMs
    });
  }

  return res.status(200).json({
    status: 'success',
    message: 'Slow simulation request succeeded!',
    latencyCategory: isSlow ? 'slow' : 'fast',
    simulatedLatencyMs: simulatedDelayMs
  });
});

/**
 * 3. Heavy Computation Route ('/heavy')
 * Simulates intensive CPU processing time to test histogram duration spikes.
 */
app.get('/heavy', async (req, res) => {
  const startTime = Date.now();
  // Synchronously calculate prime numbers to create CPU load
  let count = 0;
  for (let i = 2; i < 500000; i++) {
    let isPrime = true;
    for (let j = 2; j * j <= i; j++) {
      if (i % j === 0) {
        isPrime = false;
        break;
      }
    }
    if (isPrime) count++;
  }

  const durationMs = Date.now() - startTime;
  res.json({
    status: 'success',
    message: 'Heavy calculation task completed',
    primesFound: count,
    processingTimeMs: durationMs
  });
});

/**
 * 4. API Resource Creation Route ('/api/data')
 * Simulates POST payload processing with error validation.
 */
app.post('/api/data', (req, res) => {
  const { name, category } = req.body || {};

  if (!name || !category) {
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed: "name" and "category" are required fields.'
    });
  }

  return res.status(201).json({
    status: 'created',
    data: {
      id: getRandomInt(1000, 9999),
      name,
      category,
      createdAt: new Date().toISOString()
    }
  });
});

// Start Express Server
app.listen(PORT, () => {
  logMessage('info', `Server started successfully on http://localhost:${PORT}`);
  console.log(`Server listening on http://localhost:${PORT}`);
  console.log(`Metrics available at http://localhost:${PORT}/metrics`);
});
