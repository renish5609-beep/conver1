// Client identity for rate limits and quotas.
//
// X-Forwarded-For is a list each proxy appends to; whatever the client sent
// comes first. Render appends rather than resetting it, so the left-most
// entry is forgeable and must never be used as an identity.
//
// Strategy, most to least specific:
//   1. CLIENT_IP_HEADER set (e.g. true-client-ip behind an edge that always
//      overwrites it): use that header.
//   2. TRUSTED_PROXY_HOPS = N: the Nth entry from the right, the address the
//      outermost trusted proxy saw.
//   3. Neither: the right-most entry, which the nearest proxy appended and
//      the client cannot influence. If more proxies sit in front, this is a
//      proxy address and clients share a bucket: stricter, never bypassable.
// Without any X-Forwarded-For (local development, tests), the socket address.

const net = require('node:net');

function normalize(ip) {
  if (!ip) return null;
  let v = String(ip).trim();
  if (v.startsWith('[')) v = v.slice(1, v.indexOf(']'));           // [::1]:port
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(v)) v = v.split(':')[0]; // 1.2.3.4:port
  if (v.startsWith('::ffff:') && net.isIPv4(v.slice(7))) v = v.slice(7);
  return net.isIP(v) ? v : null;
}

// IPv6 clients usually control a whole /64; key on that prefix so rotating
// addresses inside one allocation does not mint fresh budgets.
function bucketFor(ip) {
  if (!net.isIPv6(ip)) return ip;
  const full = expandV6(ip);
  return full ? full.split(':').slice(0, 4).join(':') + '::/64' : ip;
}
function expandV6(ip) {
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  if (tail === undefined && h.length !== 8) return null;
  const fill = Array(8 - h.length - t.length).fill('0');
  return [...h, ...fill, ...t].map(p => p.padStart(4, '0')).join(':');
}

function createClientIp({ trustedHops = 0, header = '' } = {}, logger) {
  let shapeLogged = false;
  return function clientIp(req) {
    const socketIp = normalize(req.socket?.remoteAddress) || 'unknown';
    const xff = String(req.headers['x-forwarded-for'] || '');
    const chain = xff.split(',').map(s => s.trim()).filter(Boolean);

    if (!shapeLogged && chain.length && logger) {
      // Header shape only, never addresses: enough to choose the right depth.
      shapeLogged = true;
      logger.info('client_ip_shape', {
        xff_entries: chain.length,
        has_true_client_ip: Boolean(req.headers['true-client-ip']),
        has_cf_connecting_ip: Boolean(req.headers['cf-connecting-ip']),
        has_x_real_ip: Boolean(req.headers['x-real-ip']),
        configured_hops: trustedHops,
        configured_header: header || null,
      });
    }

    if (header) {
      const v = normalize(String(req.headers[header] || '').split(',')[0]);
      if (v) return v;
    }
    if (!chain.length) return socketIp;
    const idx = trustedHops > 0 ? chain.length - trustedHops : chain.length - 1;
    return normalize(chain[Math.max(0, idx)]) || socketIp;
  };
}

module.exports = { createClientIp, normalize, bucketFor };
