var assert = require('node:assert/strict');
var test = require('node:test');
var invoice = require('../lib/invoice');
var ledger = require('../lib/ledger');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function recordOrder(db, items, coupon) {
  var totals = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '2026-01-01',
    customer: 'Test Customer',
    customerId: 1,
    paymentMode: 'khata',
    items: items,
    coupon: coupon,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });
}

test('invoice matches the recorded charge when both paths use the default GST rate', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = recordOrder(db, [{ name: 'Unclassified item', price: 100, qty: 2 }], '');
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 236);
  assert.deepEqual(figures, {
    subtotal: 200, discount: 0, tax: 36, cgst: 18, sgst: 18, total: 236,
    rows: [{
      name: 'Unclassified item', sku: '-', hsn: '-', qty: 2, price: 100,
      gstPercent: 18, line: 200, lineTax: 36
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice applies the same HSN rates as checkout pricing', function () {
  var db = { nextOrderId: 1, orders: [], customers: [{ id: 1, name: 'Test Customer' }] };
  var items = [
    { name: 'Rice', hsn: '1006', price: 100, qty: 2 },
    { name: 'Ghee', hsn: '0405', price: 100, qty: 1 }
  ];
  var billed = pricing.computeTotals(items, '');
  assert.deepEqual(billed.lines.map(function (line) {
    return [line.gstPercent, line.tax];
  }), [[5, 10], [12, 12]]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [22, 11, 11, 322]);

  assert.equal(ledger.chargeOrderToKhata(db, 1, billed.total).ok, true);
  var order = recordOrder(db, items, '');
  assert.equal(db.customers[0].totalBilled, 322);
  assert.equal(order.total, 322);

  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.hsn, row.gstPercent, row.lineTax];
  }), [['1006', 5, 10], ['0405', 12, 12]]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [22, 11, 11, 322]);

  var html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">\u20b922\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">\u20b9322\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 1, date: '2026-01-01', customer: 'Test Customer', coupon: '',
      ledgerSubtotal: 300, ledgerDiscount: 0, ledgerTax: 22, ledgerTotal: 322,
      invoiceDiscount: 0, invoiceTax: 22, invoiceTotal: 322, delta: 0, matched: true
    }]
  });
});

test('invoice uses the capped coupon discount and post-discount GST from checkout', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = recordOrder(db, [{ name: 'Tea', hsn: '0902', price: 1000, qty: 2 }], 'SAVE10');
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([order.subtotal, order.discount, order.tax, order.total], [2000, 150, 333, 2183]);
  assert.deepEqual([figures.discount, figures.tax, figures.cgst, figures.sgst, figures.total],
    [150, 333, 166.5, 166.5, 2183]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice reconciliation matches GST and total for a percent coupon', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = recordOrder(db, [{ name: 'Tea', hsn: '0902', price: 500, qty: 1 }], 'SAVE10');
  var figures = invoice.computeInvoiceFigures(order);
  var reconciliation = reports.getGstReconciliation(db);

  assert.deepEqual([order.discount, order.tax, order.total], [50, 81, 531]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 81, 531]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  assert.equal(reconciliation.rows[0].matched, true);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.totalDelta, 0);
});

test('invoice applies flat coupon discounts before GST like checkout pricing', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = recordOrder(db, [{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }], 'FLAT50');
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([order.discount, order.tax, order.total], [50, 45, 295]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 45, 295]);
});

test('invoice uses the same explicit zero and decimal GST rates as checkout', function () {
  var items = [
    { name: 'Zero-rated item', price: 100, qty: 1, gstRate: 0 },
    { name: 'Decimal-rate item', price: 100, qty: 1, gstRate: 0.05 }
  ];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) {
    return [line.gstPercent, line.tax];
  }), [[0, 0], [5, 5]]);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[0, 0], [5, 5]]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total],
    [5, 2.5, 2.5, 205]);
});

test('invoice line taxes sum to checkout GST after per-line rounding', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = recordOrder(db, [
    { name: 'Small sale A', price: 0.03, qty: 1 },
    { name: 'Small sale B', price: 0.03, qty: 1 }
  ], '');
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([order.tax, order.total], [0.02, 0.08]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.01, 0.08]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice figures match checkout pricing for HSN rates and coupons', function () {
  var items = [
    { name: 'Rice', hsn: '1006', price: 100, qty: 2 },
    { name: 'Ghee', hsn: '0405', price: 100, qty: 1 }
  ];
  var expected = pricing.computeTotals(items, 'WELCOME');
  var actual = invoice.computeInvoiceFigures({ items: items, coupon: 'WELCOME' });

  assert.deepEqual([actual.subtotal, actual.discount, actual.tax, actual.cgst, actual.sgst, actual.total],
    [expected.subtotal, expected.discount, expected.tax, expected.cgst, expected.sgst, expected.total]);
  assert.deepEqual([actual.discount, actual.tax, actual.cgst, actual.sgst, actual.total],
    [15, 20.9, 10.45, 10.45, 305.9]);
  assert.deepEqual(actual.rows.map(function (row) {
    return [row.hsn, row.gstPercent, row.lineTax];
  }), [['1006', 5, 9.5], ['0405', 12, 11.4]]);
});
