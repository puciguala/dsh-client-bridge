import crypto from 'node:crypto';

function frame(data, opcode = 1) {
  const payload = Buffer.from(data);
  const header = [];
  header.push(0x80 | opcode);
  if (payload.length < 126) header.push(payload.length);
  else if (payload.length <= 0xffff) header.push(126, payload.length >> 8, payload.length & 255);
  else header.push(127, 0, 0, 0, 0, payload.length >>> 24, payload.length >>> 16 & 255, payload.length >>> 8 & 255, payload.length & 255);
  return Buffer.concat([Buffer.from(header), payload]);
}

export function acceptKey(key) {
  return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

export class WebSocketPeer {
  constructor(socket, onMessage, onClose = () => {}) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
    this.onClose = onClose;
    socket.on('data', (chunk) => this.read(chunk));
    socket.on('close', () => onClose());
    socket.on('error', () => onClose());
  }

  read(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; const high = this.buffer.readUInt32BE(2); const low = this.buffer.readUInt32BE(6); if (high > 0) return this.close(); length = low; offset = 10; }
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = this.buffer.subarray(offset - 4, offset);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 8) return this.close();
      if (opcode === 9) { this.socket.write(frame(payload, 10)); continue; }
      if (opcode === 1) {
        try { this.onMessage(JSON.parse(payload.toString('utf8'))); } catch {}
      }
    }
  }

  send(value) { if (!this.socket.destroyed) this.socket.write(frame(JSON.stringify(value))); }
  close() { try { this.socket.write(frame('', 8)); } catch {} try { this.socket.destroy(); } catch {} }
}
