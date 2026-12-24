const fs = require('fs');
const path = require('path');

const DRIVER_JS = path.join(__dirname, '../src/routes/driver.js');

describe('driver.js has no test booking backdoor routes', () => {
  const driverSource = fs.readFileSync(DRIVER_JS, 'utf8');

  test('does not register GET /bookings/test-simple', () => {
    expect(driverSource).not.toMatch(/router\.get\(['"]\/bookings\/test-simple['"]/);
    expect(driverSource).not.toMatch(/\/api\/driver\/bookings\/test-simple/);
  });

  test('does not register GET /bookings/test-backdoor', () => {
    expect(driverSource).not.toMatch(/router\.get\(['"]\/bookings\/test-backdoor['"]/);
    expect(driverSource).not.toMatch(/\/api\/driver\/bookings\/test-backdoor/);
  });
});