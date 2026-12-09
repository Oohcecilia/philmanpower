'use strict';
/**
 * Minimal SMTP server for integration tests.
 *
 * Accepts unauthenticated plaintext SMTP (used with SMTP_ALLOW_INSECURE) and
 * captures each delivered message. `reject(email)` lets a test simulate a
 * per-recipient hard failure; `defer(email, attempt)` simulates a temporary
 * failure by returning a 4xx response for the given attempt.
 */
const net = require('node:net');

function startFakeSmtp({ reject = () => false, defer = () => null } = {}) {
  const messages = [];
  const sockets = new Set();
  const attempts = new Map();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.write('220 fake-smtp ESMTP\r\n');

    let buffer = '';
    let inData = false;
    let data = '';
    let from = '';
    let recipients = [];

    const reset = () => {
      inData = false;
      data = '';
      from = '';
      recipients = [];
    };

    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\r\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);

        if (inData) {
          if (line === '.') {
            messages.push({ from, to: recipients, raw: data });
            inData = false;
            socket.write('250 OK queued\r\n');
          } else {
            data += `${line.startsWith('..') ? line.slice(1) : line}\n`;
          }
          continue;
        }

        if (/^EHLO/i.test(line)) {
          socket.write('250-fake-smtp\r\n250-SIZE 10485760\r\n250-8BITMIME\r\n250 OK\r\n');
        } else if (/^HELO/i.test(line)) {
          socket.write('250 fake-smtp\r\n');
        } else if (/^MAIL FROM:/i.test(line)) {
          from = line.replace(/^MAIL FROM:\s*/i, '');
          socket.write('250 OK\r\n');
        } else if (/^RCPT TO:/i.test(line)) {
          const match = line.match(/<([^>]+)>/);
          const email = match ? match[1].trim().toLowerCase() : '';
          const attempt = (attempts.get(email) || 0) + 1;
          attempts.set(email, attempt);
          const deferral = defer(email, attempt);
          if (deferral) {
            socket.write(`${deferral}\r\n`);
          } else if (reject(email)) {
            socket.write('550 5.1.1 mailbox unavailable\r\n');
          } else {
            recipients.push(email);
            socket.write('250 OK\r\n');
          }
        } else if (/^DATA/i.test(line)) {
          inData = true;
          data = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^RSET/i.test(line)) {
          reset();
          socket.write('250 OK\r\n');
        } else if (/^NOOP/i.test(line)) {
          socket.write('250 OK\r\n');
        } else if (/^QUIT/i.test(line)) {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });

    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return new Promise((resolve, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        messages,
        close: () =>
          new Promise((resolveClose) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

module.exports = { startFakeSmtp };
