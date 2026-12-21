import os from 'node:os';
import dgram from 'node:dgram';

function isLanIPv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  if (parts[0] === 127 || parts[0] === 169 && parts[1] === 254) return false;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return false;
  return parts[0] === 10 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
}

export function getLanAddresses() {
  const values = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const entry of interfaces || []) {
      if (entry.family === 'IPv4' && !entry.internal && isLanIPv4(entry.address)) values.push(entry.address);
    }
  }
  return [...new Set(values)].sort();
}

export function startUdpDiscovery({ port, getResponse, onError = () => {} }) {
  const socket = dgram.createSocket('udp4');
  socket.on('error', onError);
  socket.on('message', (message, remote) => {
    let request;
    try { request = JSON.parse(message.toString('utf8')); } catch { return; }
    if (request?.type !== 'discover' || request.protocolVersion !== 1) return;
    const response = Buffer.from(JSON.stringify(getResponse(request)));
    socket.send(response, remote.port, remote.address);
  });
  socket.bind(port, '0.0.0.0');
  return () => { try { socket.close(); } catch {} };
}

export function sameAddresses(a, b) {
  return JSON.stringify([...new Set(a || [])].sort()) === JSON.stringify([...new Set(b || [])].sort());
}
