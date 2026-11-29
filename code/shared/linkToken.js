// Random link codes for /scan, /dash and /work pages. Letters and digits only: a code ending in "_" or "-"
// gets cut off when Slack, texts or email apps turn the address into a link.
const crypto = require('crypto');
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function linkToken(len = 18) {
  let s = '';
  for (let i = 0; i < len; i++) s += ABC[crypto.randomInt(ABC.length)];
  return s;
}
module.exports = { linkToken };
