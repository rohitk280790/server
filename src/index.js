const os = require('node:os');
const { createTrackerServer } = require('./app');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function getLanAddresses() {
  const addresses = [];
  const interfaces = os.networkInterfaces();
  for (const list of Object.values(interfaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        addresses.push(info.address);
      }
    }
  }
  return addresses;
}

const { server, closeAll } = createTrackerServer({
  dbPath: process.env.DB_PATH || undefined
});

server.listen(PORT, HOST, () => {
  console.log(`School Van Tracker server listening on http://localhost:${PORT}`);
  console.log(`Android Emulator URL: http://10.0.2.2:${PORT}`);
  for (const ip of getLanAddresses()) {
    console.log(`Phone on same Wi-Fi URL: http://${ip}:${PORT}`);
  }
});

process.on('SIGINT', () => {
  closeAll();
  server.close(() => process.exit(0));
});
