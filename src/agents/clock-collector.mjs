// UDP collector for the public clock-map convention (protocol.md). The new
// control box sends JSON datagrams {kind:'clock-map', boot, ssrc, sampleAt,
// elapsedUsec:[lo,hi], outputRoute} to this separate local port. Every map is
// also appended to clock-maps.jsonl in the round artifact directory.

import { createSocket } from 'node:dgram';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export class ClockCollector {
  constructor({ host = '127.0.0.1', port = 0, artifactDir = null, log = () => {} } = {}) {
    this.host = host;
    this.port = port;
    this.artifactDir = artifactDir;
    this.log = log;
    this.socket = createSocket('udp4');
    this.boundPort = null;
    this.maps = [];
    this.jsonlPath = artifactDir ? join(artifactDir, 'clock-maps.jsonl') : null;
    this.socket.on('message', (buf) => {
      try {
        const msg = JSON.parse(buf.toString('utf8'));
        if (msg?.kind === 'clock-map') {
          this.maps.push(msg);
          if (this.jsonlPath) void appendFile(this.jsonlPath, JSON.stringify(msg) + '\n').catch(() => {});
        }
      } catch (err) {
        this.log(`clock collector bad datagram: ${err.message}`);
      }
    });
    this.socket.on('error', err => this.log(`clock collector error: ${err.message}`));
  }

  async start() {
    if (this.artifactDir) await mkdir(this.artifactDir, { recursive: true });
    await new Promise((resolve, reject) => {
      this.socket.once('listening', resolve);
      this.socket.once('error', reject);
      this.socket.bind(this.port, this.host);
    });
    this.boundPort = this.socket.address().port;
    return this;
  }

  get address() {
    return { host: this.host, port: this.boundPort };
  }

  async close() {
    await new Promise(resolve => this.socket.close(resolve));
  }
}
