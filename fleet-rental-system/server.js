const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { connect } = require('./db');
const { parseDate, today } = require('./utils');
const mongoServices = {
  vehicles: require('./services/vehicles'),
  customers: require('./services/customers'),
  bookings: require('./services/bookings'),
  returns: require('./services/returns'),
  payments: require('./services/payments'),
  maintenance: require('./services/maintenance'),
  reports: require('./services/reports')
};
const { createDemoStore } = require('./demo-store');

let demoStore = null;
async function getBackend() {
  if (process.env.DEMO_MODE === '1') {
    if (!demoStore) demoStore = createDemoStore();
    return { mode: 'demo', ...demoStore };
  }
  try {
    await connect();
    return { mode: 'mongodb', ...mongoServices };
  } catch {
    if (!demoStore) demoStore = createDemoStore();
    return { mode: 'demo', ...demoStore };
  }
}

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_FILE = path.join(__dirname, 'public', 'index.html');

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) reject(new Error('Request body too large'));
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method;

  try {
    const backend = await getBackend();
    if (method === 'GET' && pathname === '/api/mode') {
      return sendJson(res, 200, { mode: backend.mode });
    }
    const { vehicles, customers, bookings, returns, payments, maintenance, reports } = backend;
    // Vehicles
    if (method === 'GET' && pathname === '/api/vehicles') {
      const start = urlObj.searchParams.get('start');
      const end = urlObj.searchParams.get('end');
      const type = urlObj.searchParams.get('type') || null;
      if (start && end) {
        return sendJson(res, 200, await vehicles.availableVehicles(parseDate(start), parseDate(end), type));
      }
      return sendJson(res, 200, await vehicles.listVehicles());
    }

    if (method === 'POST' && pathname === '/api/vehicles') {
      const b = await readBody(req);
      const created = await vehicles.addVehicle({
        regNo: b.regNo,
        make: b.make,
        model: b.model,
        type: b.type,
        dailyRate: Number(b.dailyRate),
        odometer: Number(b.odometer || 0)
      });
      return sendJson(res, 201, created);
    }

    // Customers
    if (method === 'GET' && pathname === '/api/customers') {
      return sendJson(res, 200, await customers.listCustomers());
    }

    if (method === 'POST' && pathname === '/api/customers') {
      const b = await readBody(req);
      const created = await customers.addCustomer({
        name: b.name,
        phone: b.phone,
        email: b.email,
        licenseNo: b.licenseNo,
        licenseExpiry: parseDate(b.licenseExpiry)
      });
      return sendJson(res, 201, created);
    }

    // Bookings
    if (method === 'GET' && pathname === '/api/bookings') {
      const status = urlObj.searchParams.get('status');
      return sendJson(res, 200, await bookings.listBookings(status ? { status } : {}));
    }

    if (method === 'POST' && pathname === '/api/bookings') {
      const b = await readBody(req);
      const result = await bookings.createBooking({
        regNo: b.regNo,
        email: b.email,
        startDate: parseDate(b.startDate),
        endDate: parseDate(b.endDate)
      });
      return sendJson(res, 201, result);
    }

    const startMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/start$/);
    if (method === 'POST' && startMatch) {
      const b = await readBody(req);
      const agreement = await bookings.startRental(decodeURIComponent(startMatch[1]), b.method || 'cash');
      return sendJson(res, 200, agreement);
    }

    const returnMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/return$/);
    if (method === 'POST' && returnMatch) {
      const b = await readBody(req);
      const result = await returns.returnVehicle({
        bookingNo: decodeURIComponent(returnMatch[1]),
        returnDate: parseDate(b.returnDate),
        endOdometer: Number(b.endOdometer),
        damageCharge: Number(b.damageCharge || 0),
        method: b.method || 'cash'
      });
      return sendJson(res, 200, result);
    }

    const cancelMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      await bookings.cancelBooking(decodeURIComponent(cancelMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // Payments
    const payMatch = pathname.match(/^\/api\/payments\/([^/]+)$/);
    if (method === 'GET' && payMatch) {
      return sendJson(res, 200, await payments.paymentsFor(decodeURIComponent(payMatch[1])));
    }

    if (method === 'POST' && pathname === '/api/payments') {
      const b = await readBody(req);
      const created = await payments.addPayment(
        b.bookingNo,
        Number(b.amount),
        b.method || 'cash',
        b.type || 'rental'
      );
      return sendJson(res, 201, created);
    }

    // Maintenance
    if (method === 'GET' && pathname === '/api/maintenance') {
      return sendJson(res, 200, await maintenance.listMaintenance());
    }

    if (method === 'POST' && pathname === '/api/maintenance') {
      const b = await readBody(req);
      const created = await maintenance.scheduleMaintenance({
        regNo: b.regNo,
        type: b.type,
        description: b.description || '',
        startDate: parseDate(b.startDate),
        endDate: parseDate(b.endDate)
      });
      return sendJson(res, 201, created);
    }

    const mStartMatch = pathname.match(/^\/api\/maintenance\/([^/]+)\/start$/);
    if (method === 'POST' && mStartMatch) {
      await maintenance.startMaintenance(decodeURIComponent(mStartMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    const mCompleteMatch = pathname.match(/^\/api\/maintenance\/([^/]+)\/complete$/);
    if (method === 'POST' && mCompleteMatch) {
      const b = await readBody(req);
      await maintenance.completeMaintenance(decodeURIComponent(mCompleteMatch[1]), Number(b.cost));
      return sendJson(res, 200, { ok: true });
    }

    // Reports
    if (method === 'GET' && pathname === '/api/reports/overview') {
      const year = Number(urlObj.searchParams.get('year') || today().getUTCFullYear());
      const [fleetStatus, overdueRentals, topCustomers, maintenanceCost, revenueByMonth] = await Promise.all([
        reports.fleetStatus(),
        reports.overdueRentals(),
        reports.topCustomers(5),
        reports.maintenanceCost(),
        reports.revenueByMonth(year)
      ]);
      return sendJson(res, 200, { year, fleetStatus, overdueRentals, topCustomers, maintenanceCost, revenueByMonth });
    }

    if (method === 'GET' && pathname === '/api/reports/utilization') {
      const from = parseDate(urlObj.searchParams.get('from'));
      const to = parseDate(urlObj.searchParams.get('to'));
      return sendJson(res, 200, await reports.utilization(from, to));
    }

    if (method === 'GET' && pathname === '/api/reports/revenue-by-type') {
      const from = parseDate(urlObj.searchParams.get('from'));
      const to = parseDate(urlObj.searchParams.get('to'));
      return sendJson(res, 200, await reports.revenueByVehicleType(from, to));
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const msg = err.code === 11000 ? 'This record already exists (duplicate unique field)' : err.message;
    return sendJson(res, 400, { error: msg });
  }
}

async function handler(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (urlObj.pathname.startsWith('/api/')) {
    return handleApi(req, res, urlObj);
  }

  if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/index.html')) {
    fs.readFile(PUBLIC_FILE, 'utf8', (err, html) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        return res.end('Failed to load frontend');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
}

module.exports = handler;

if (require.main === module) {
  const server = http.createServer(handler);
  getBackend().then(() => {
    server.listen(PORT, () => {
      console.log(`Fleet Rental Web Dashboard running at http://localhost:${PORT}`);
    });
  });
}
