const config = require('./config');
const { calcCharge, calcLateFee } = require('./billing');
const { DAY, today, addDays, parseDate, daysBetween, round2, fmt } = require('./utils');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function createDemoStore() {
  const counters = { booking: 0, agreement: 0, payment: 0, maintenance: 0 };
  const vehicles = [];
  const customers = [];
  const bookings = [];
  const agreements = [];
  const payments = [];
  const returnsList = [];
  const maintenance = [];

  const nextNo = (name, prefix) => {
    counters[name] += 1;
    return prefix + String(counters[name]).padStart(4, '0');
  };

  function addVehicle(data) {
    const regNo = data.regNo.toUpperCase();
    if (vehicles.some(v => v.regNo === regNo)) throw new Error('This record already exists (duplicate unique field)');
    const v = {
      _id: 'v_' + (vehicles.length + 1),
      regNo,
      make: data.make,
      model: data.model,
      type: data.type,
      dailyRate: Number(data.dailyRate),
      odometer: Number(data.odometer || 0),
      status: 'available',
      createdAt: new Date()
    };
    vehicles.push(v);
    return v;
  }

  function listVehicles() {
    return [...vehicles].sort((a, b) => a.regNo.localeCompare(b.regNo));
  }

  function availableVehicles(start, end, type) {
    const busyIds = new Set();
    bookings.forEach(b => {
      if ((b.status === 'booked' || b.status === 'active') && b.startDate < end && b.endDate > start) {
        busyIds.add(b.vehicleId);
      }
    });
    maintenance.forEach(m => {
      if (m.startDate < end && m.endDate > start) {
        busyIds.add(m.vehicleId);
      }
    });
    return vehicles
      .filter(v => !busyIds.has(v._id) && (!type || v.type === type))
      .sort((a, b) => a.dailyRate - b.dailyRate);
  }

  function addCustomer(data) {
    const email = data.email.toLowerCase();
    const licenseNo = data.licenseNo.toUpperCase();
    if (customers.some(c => c.email === email || c.licenseNo === licenseNo)) {
      throw new Error('This record already exists (duplicate unique field)');
    }
    const c = {
      _id: 'c_' + (customers.length + 1),
      name: data.name,
      phone: data.phone,
      email,
      licenseNo,
      licenseExpiry: data.licenseExpiry,
      createdAt: new Date()
    };
    customers.push(c);
    return c;
  }

  function listCustomers() {
    return [...customers].sort((a, b) => a.name.localeCompare(b.name));
  }

  function recordPayment(bookingId, amount, method, type, paidOn = new Date()) {
    const p = {
      _id: 'p_' + (payments.length + 1),
      paymentNo: nextNo('payment', 'PAY-'),
      bookingId,
      amount: round2(amount),
      method,
      type,
      paidOn
    };
    payments.push(p);
    return p;
  }

  function totalPaid(bookingId) {
    return payments.filter(p => p.bookingId === bookingId).reduce((s, p) => s + p.amount, 0);
  }

  function createBooking(data) {
    const start = data.startDate;
    const end = data.endDate;
    if (end <= start) throw new Error('End date must be after the start date');

    const vehicle = vehicles.find(v => v.regNo === data.regNo.toUpperCase());
    if (!vehicle) throw new Error('Vehicle not found');

    const customer = customers.find(c => c.email === data.email.toLowerCase());
    if (!customer) throw new Error('Customer not found');

    if (customer.licenseExpiry < end) {
      throw new Error('Driving license expires before the rental ends (' + fmt(customer.licenseExpiry) + ')');
    }

    const clash = bookings.find(b =>
      b.vehicleId === vehicle._id &&
      (b.status === 'booked' || b.status === 'active') &&
      b.startDate < end && b.endDate > start
    );
    if (clash) {
      throw new Error('Vehicle is already booked ' + fmt(clash.startDate) + ' to ' + fmt(clash.endDate) + ' (' + clash.bookingNo + ')');
    }

    const workshop = maintenance.find(m =>
      m.vehicleId === vehicle._id && m.startDate < end && m.endDate > start
    );
    if (workshop) {
      throw new Error('Vehicle is in maintenance ' + fmt(workshop.startDate) + ' to ' + fmt(workshop.endDate));
    }

    const days = daysBetween(start, end);
    const bill = calcCharge(vehicle.dailyRate, days);
    const booking = {
      _id: 'b_' + (bookings.length + 1),
      bookingNo: nextNo('booking', 'BK-'),
      vehicleId: vehicle._id,
      customerId: customer._id,
      startDate: start,
      endDate: end,
      days,
      dailyRate: vehicle.dailyRate,
      estimate: bill.total,
      status: 'booked',
      createdAt: new Date()
    };
    bookings.push(booking);
    return { booking, bill };
  }

  function startRental(bookingNo, method = 'cash', onDate = new Date()) {
    const booking = bookings.find(b => b.bookingNo === bookingNo);
    if (!booking) throw new Error('Booking not found');
    if (booking.status !== 'booked') throw new Error('Only a booked booking can be started (status is ' + booking.status + ')');

    const vehicle = vehicles.find(v => v._id === booking.vehicleId);
    if (vehicle.status !== 'available') throw new Error('Vehicle is not available right now (' + vehicle.status + ')');

    const deposit = round2(booking.estimate * config.DEPOSIT_PERCENT);
    const agreement = {
      _id: 'a_' + (agreements.length + 1),
      agreementNo: nextNo('agreement', 'AGR-'),
      bookingId: booking._id,
      customerId: booking.customerId,
      vehicleId: booking.vehicleId,
      signedOn: onDate,
      startOdometer: vehicle.odometer,
      depositAmount: deposit,
      terms: 'Standard rental terms. Fuel full to full. Late return charged extra.'
    };
    agreements.push(agreement);
    recordPayment(booking._id, deposit, method, 'deposit', onDate);
    booking.status = 'active';
    vehicle.status = 'rented';
    return agreement;
  }

  function returnVehicle(data) {
    const booking = bookings.find(b => b.bookingNo === data.bookingNo);
    if (!booking) throw new Error('Booking not found');
    if (booking.status !== 'active') throw new Error('This rental is not active (status is ' + booking.status + ')');

    const agreement = agreements.find(a => a.bookingId === booking._id);
    if (data.returnDate < booking.startDate) throw new Error('Return date is before the rental start');
    if (data.endOdometer < agreement.startOdometer) {
      throw new Error('End odometer cannot be less than start odometer (' + agreement.startOdometer + ')');
    }

    const damage = Number(data.damageCharge || 0);
    const lateDays = data.returnDate > booking.endDate ? daysBetween(booking.endDate, data.returnDate) : 0;
    const lateFee = calcLateFee(booking.dailyRate, lateDays);
    const total = round2(booking.estimate + lateFee + damage);
    const paid = totalPaid(booking._id);
    const balance = round2(total - paid);

    if (balance > 0) recordPayment(booking._id, balance, data.method, 'final', data.returnDate);
    else if (balance < 0) recordPayment(booking._id, balance, data.method, 'refund', data.returnDate);

    const kmDriven = data.endOdometer - agreement.startOdometer;
    returnsList.push({
      bookingId: booking._id,
      returnedOn: data.returnDate,
      endOdometer: data.endOdometer,
      kmDriven,
      lateDays,
      lateFee,
      damageCharge: damage,
      totalCharge: total
    });

    booking.status = 'completed';
    booking.finalCharge = total;
    booking.returnedOn = data.returnDate;

    const vehicle = vehicles.find(v => v._id === booking.vehicleId);
    vehicle.status = 'available';
    vehicle.odometer = data.endOdometer;

    return { rentalCharge: booking.estimate, lateDays, lateFee, damage, total, paid, balance, kmDriven };
  }

  function cancelBooking(bookingNo) {
    const booking = bookings.find(b => b.bookingNo === bookingNo);
    if (!booking) throw new Error('Booking not found');
    if (booking.status !== 'booked') throw new Error('Only bookings that have not started can be cancelled');
    booking.status = 'cancelled';
    booking.cancelledOn = new Date();
  }

  function listBookings(filter = {}) {
    return bookings
      .filter(b => !filter.status || b.status === filter.status)
      .map(b => {
        const v = vehicles.find(x => x._id === b.vehicleId);
        const c = customers.find(x => x._id === b.customerId);
        return {
          bookingNo: b.bookingNo,
          regNo: v.regNo,
          customer: c.name,
          startDate: b.startDate,
          endDate: b.endDate,
          days: b.days,
          estimate: b.estimate,
          status: b.status
        };
      })
      .sort((a, b) => b.startDate - a.startDate);
  }

  function addPayment(bookingNo, amount, method, type = 'rental') {
    const booking = bookings.find(b => b.bookingNo === bookingNo);
    if (!booking) throw new Error('Booking not found');
    if (booking.status === 'cancelled') throw new Error('Booking is cancelled');
    if (!(amount > 0)) throw new Error('Amount must be more than 0');
    return recordPayment(booking._id, amount, method, type);
  }

  function paymentsFor(bookingNo) {
    const booking = bookings.find(b => b.bookingNo === bookingNo);
    if (!booking) throw new Error('Booking not found');
    const list = payments.filter(p => p.bookingId === booking._id).sort((a, b) => a.paidOn - b.paidOn);
    return { booking, payments: list, paid: totalPaid(booking._id) };
  }

  function scheduleMaintenance(data) {
    if (data.endDate <= data.startDate) throw new Error('End date must be after the start date');
    const vehicle = vehicles.find(v => v.regNo === data.regNo.toUpperCase());
    if (!vehicle) throw new Error('Vehicle not found');

    const clash = bookings.find(b =>
      b.vehicleId === vehicle._id &&
      (b.status === 'booked' || b.status === 'active') &&
      b.startDate < data.endDate && b.endDate > data.startDate
    );
    if (clash) {
      throw new Error('Vehicle has booking ' + clash.bookingNo + ' (' + fmt(clash.startDate) + ' to ' + fmt(clash.endDate) + ') in that period');
    }

    const record = {
      _id: 'm_' + (maintenance.length + 1),
      maintenanceNo: nextNo('maintenance', 'MNT-'),
      vehicleId: vehicle._id,
      type: data.type,
      description: data.description || '',
      startDate: data.startDate,
      endDate: data.endDate,
      cost: null,
      status: 'scheduled'
    };
    maintenance.push(record);
    return record;
  }

  function startMaintenance(maintenanceNo) {
    const record = maintenance.find(m => m.maintenanceNo === maintenanceNo);
    if (!record) throw new Error('Maintenance record not found');
    if (record.status !== 'scheduled') throw new Error('Already ' + record.status);
    const vehicle = vehicles.find(v => v._id === record.vehicleId);
    if (vehicle.status !== 'available') throw new Error('Vehicle is ' + vehicle.status + ', cannot go to maintenance now');
    const t = today();
    record.startDate = record.startDate > t ? t : record.startDate;
    record.status = 'in_progress';
    vehicle.status = 'maintenance';
  }

  function completeMaintenance(maintenanceNo, cost) {
    const record = maintenance.find(m => m.maintenanceNo === maintenanceNo);
    if (!record) throw new Error('Maintenance record not found');
    if (record.status !== 'in_progress') throw new Error('Maintenance must be in progress to complete it');
    if (!(cost >= 0)) throw new Error('Cost must be a number');
    record.status = 'done';
    record.cost = Number(cost);
    record.endDate = new Date() > record.startDate ? new Date() : new Date(record.startDate.getTime() + 1);
    const vehicle = vehicles.find(v => v._id === record.vehicleId);
    vehicle.status = 'available';
  }

  function listMaintenance() {
    return maintenance
      .map(m => {
        const v = vehicles.find(x => x._id === m.vehicleId);
        return {
          maintenanceNo: m.maintenanceNo,
          regNo: v.regNo,
          type: m.type,
          startDate: m.startDate,
          endDate: m.endDate,
          cost: m.cost,
          status: m.status
        };
      })
      .sort((a, b) => b.startDate - a.startDate);
  }

  function revenueByMonth(year) {
    const from = new Date(Date.UTC(year, 0, 1));
    const to = new Date(Date.UTC(year + 1, 0, 1));
    const map = new Map();
    payments.forEach(p => {
      if (p.paidOn >= from && p.paidOn < to) {
        const m = p.paidOn.getUTCMonth();
        const cur = map.get(m) || { payments: 0, revenue: 0 };
        cur.payments += 1;
        cur.revenue += p.amount;
        map.set(m, cur);
      }
    });
    return [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([m, v]) => ({ month: MONTHS[m], payments: v.payments, revenue: round2(v.revenue) }));
  }

  function revenueByVehicleType(from, to) {
    const map = new Map();
    payments.forEach(p => {
      if (p.paidOn >= from && p.paidOn < to) {
        const b = bookings.find(x => x._id === p.bookingId);
        const v = b && vehicles.find(x => x._id === b.vehicleId);
        if (!v) return;
        const cur = map.get(v.type) || { payments: 0, revenue: 0 };
        cur.payments += 1;
        cur.revenue += p.amount;
        map.set(v.type, cur);
      }
    });
    return [...map.entries()]
      .map(([vehicleType, v]) => ({ vehicleType, payments: v.payments, revenue: round2(v.revenue) }))
      .sort((a, b) => b.revenue - a.revenue);
  }

  function utilization(from, to) {
    const periodDays = daysBetween(from, to);
    const active = bookings.filter(b =>
      (b.status === 'active' || b.status === 'completed') && b.startDate < to && b.endDate > from
    );
    return vehicles.map(v => {
      let rentedDays = 0;
      let trips = 0;
      active.filter(b => b.vehicleId === v._id).forEach(b => {
        const s = b.startDate > from ? b.startDate : from;
        const e = b.endDate < to ? b.endDate : to;
        rentedDays += Math.round((e - s) / DAY);
        trips += 1;
      });
      return {
        regNo: v.regNo,
        vehicle: v.make + ' ' + v.model,
        trips,
        rentedDays,
        utilization: round2((rentedDays / periodDays) * 100) + '%'
      };
    }).sort((a, b) => parseFloat(b.utilization) - parseFloat(a.utilization));
  }

  function fleetStatus() {
    const map = new Map();
    vehicles.forEach(v => {
      const cur = map.get(v.status) || { count: 0, odo: 0 };
      cur.count += 1;
      cur.odo += v.odometer;
      map.set(v.status, cur);
    });
    return [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([status, s]) => ({ status, vehicles: s.count, avgOdometer: Math.round(s.odo / s.count) }));
  }

  function maintenanceCost() {
    const map = new Map();
    maintenance.filter(m => m.status === 'done').forEach(m => {
      const cur = map.get(m.vehicleId) || { jobs: 0, totalCost: 0 };
      cur.jobs += 1;
      cur.totalCost += m.cost || 0;
      map.set(m.vehicleId, cur);
    });
    return [...map.entries()].map(([vid, s]) => {
      const v = vehicles.find(x => x._id === vid);
      return { regNo: v.regNo, vehicle: v.make + ' ' + v.model, jobs: s.jobs, totalCost: s.totalCost };
    }).sort((a, b) => b.totalCost - a.totalCost);
  }

  function topCustomers(limit = 5) {
    const map = new Map();
    bookings.filter(b => b.status === 'completed').forEach(b => {
      const cur = map.get(b.customerId) || { trips: 0, spent: 0 };
      cur.trips += 1;
      cur.spent += b.finalCharge || 0;
      map.set(b.customerId, cur);
    });
    return [...map.entries()]
      .sort((a, b) => b[1].spent - a[1].spent)
      .slice(0, limit)
      .map(([cid, s]) => {
        const c = customers.find(x => x._id === cid);
        return { name: c.name, email: c.email, trips: s.trips, spent: round2(s.spent) };
      });
  }

  function overdueRentals() {
    const t = today();
    return bookings
      .filter(b => b.status === 'active' && b.endDate < t)
      .map(b => {
        const v = vehicles.find(x => x._id === b.vehicleId);
        const c = customers.find(x => x._id === b.customerId);
        return {
          bookingNo: b.bookingNo,
          regNo: v.regNo,
          customer: c.name,
          phone: c.phone,
          daysOverdue: daysBetween(b.endDate, t)
        };
      });
  }

  // Seed initial demo data matching seed.js
  [
    ['HR26AB1001', 'Maruti', 'Swift', 'hatchback', 1800, 15200],
    ['HR26CD2002', 'Hyundai', 'i20', 'hatchback', 1900, 22100],
    ['HR38EF3003', 'Honda', 'City', 'sedan', 2600, 30500],
    ['HR51GH4004', 'Toyota', 'Innova', 'suv', 4200, 48000],
    ['HR26JK5005', 'Mahindra', 'Thar', 'suv', 4800, 12000],
    ['HR10LM6006', 'Hyundai', 'Creta', 'suv', 3800, 27300],
    ['HR55NP7007', 'Tata', 'Nexon', 'suv', 3000, 9800],
    ['HR26QR8008', 'Maruti', 'Dzire', 'sedan', 2200, 18400]
  ].forEach(v => addVehicle({ regNo: v[0], make: v[1], model: v[2], type: v[3], dailyRate: v[4], odometer: v[5] }));

  const custSeeds = [
    ['Rohit Sharma', '9810000001', 'rohit@example.com', 'HR0620180001234', '2031-05-20'],
    ['Neha Verma', '9810000002', 'neha@example.com', 'DL0420190004567', '2032-08-14'],
    ['Aman Singh', '9810000003', 'aman@example.com', 'HR2620170007890', '2029-03-01'],
    ['Pooja Yadav', '9810000004', 'pooja@example.com', 'UP1420200002345', '2030-11-30'],
    ['Karan Mehta', '9810000005', 'karan@example.com', 'RJ1420160006789', '2028-01-15'],
    ['Simran Kaur', '9810000006', 'simran@example.com', 'PB0820150003210', '2026-12-10']
  ];
  custSeeds.forEach(c => addCustomer({ name: c[0], phone: c[1], email: c[2], licenseNo: c[3], licenseExpiry: parseDate(c[4]) }));

  const t = today();
  const emails = custSeeds.map(c => c[2]);
  const history = [
    ['HR26AB1001', 0, -150, 4, 0, 520, 0],
    ['HR26AB1001', 2, -120, 7, 0, 980, 0],
    ['HR26AB1001', 1, -60, 3, 1, 410, 1500],
    ['HR26CD2002', 1, -140, 5, 0, 700, 0],
    ['HR26CD2002', 3, -90, 2, 0, 260, 0],
    ['HR26CD2002', 4, -45, 6, 2, 880, 0],
    ['HR38EF3003', 2, -130, 3, 0, 390, 0],
    ['HR38EF3003', 4, -75, 10, 0, 1500, 0],
    ['HR38EF3003', 0, -30, 4, 0, 540, 3000],
    ['HR51GH4004', 3, -110, 8, 0, 1300, 0],
    ['HR51GH4004', 4, -50, 5, 1, 900, 0],
    ['HR26JK5005', 1, -95, 3, 0, 300, 5000],
    ['HR26JK5005', 0, -40, 4, 0, 480, 0],
    ['HR10LM6006', 1, -85, 6, 0, 840, 0],
    ['HR10LM6006', 2, -25, 3, 0, 350, 0],
    ['HR55NP7007', 3, -70, 5, 0, 650, 0],
    ['HR26QR8008', 4, -20, 4, 0, 500, 0]
  ].sort((a, b) => a[2] - b[2]);

  history.forEach(h => {
    const start = addDays(t, h[2]);
    const end = addDays(start, h[3]);
    const returnDate = addDays(end, h[4]);
    const { booking } = createBooking({ regNo: h[0], email: emails[h[1]], startDate: start, endDate: end });
    startRental(booking.bookingNo, 'cash', start);
    const v = vehicles.find(x => x.regNo === h[0]);
    returnVehicle({
      bookingNo: booking.bookingNo,
      returnDate,
      endOdometer: v.odometer + h[5],
      damageCharge: h[6],
      method: 'upi'
    });
  });

  const activeNow = createBooking({ regNo: 'HR55NP7007', email: emails[5], startDate: addDays(t, -2), endDate: addDays(t, 3) });
  startRental(activeNow.booking.bookingNo, 'card', addDays(t, -2));
  createBooking({ regNo: 'HR26QR8008', email: emails[1], startDate: addDays(t, 5), endDate: addDays(t, 8) });
  createBooking({ regNo: 'HR26AB1001', email: emails[4], startDate: addDays(t, 10), endDate: addDays(t, 15) });

  maintenance.push(
    {
      _id: 'm_seed_1',
      maintenanceNo: nextNo('maintenance', 'MNT-'),
      vehicleId: vehicles.find(v => v.regNo === 'HR26CD2002')._id,
      type: 'service', description: 'Regular service and oil change',
      startDate: addDays(t, -100), endDate: addDays(t, -98), cost: 3500, status: 'done'
    },
    {
      _id: 'm_seed_2',
      maintenanceNo: nextNo('maintenance', 'MNT-'),
      vehicleId: vehicles.find(v => v.regNo === 'HR38EF3003')._id,
      type: 'repair', description: 'Bumper repair and paint',
      startDate: addDays(t, -62), endDate: addDays(t, -59), cost: 6200, status: 'done'
    }
  );
  scheduleMaintenance({ regNo: 'HR10LM6006', type: 'inspection', description: 'Yearly inspection', startDate: addDays(t, 20), endDate: addDays(t, 22) });

  return {
    vehicles: { addVehicle, listVehicles, availableVehicles },
    customers: { addCustomer, listCustomers },
    bookings: { createBooking, startRental, cancelBooking, listBookings },
    returns: { returnVehicle },
    payments: { addPayment, paymentsFor },
    maintenance: { scheduleMaintenance, startMaintenance, completeMaintenance, listMaintenance },
    reports: { revenueByMonth, revenueByVehicleType, utilization, fleetStatus, maintenanceCost, topCustomers, overdueRentals }
  };
}

module.exports = { createDemoStore };
