/**
 * Browser origins allowed to call the API and open the realtime socket.
 * FRONTEND_URL may list several, comma-separated (e.g. the custom domain and
 * the *.vercel.app URL). Trailing slashes are ignored.
 */
export const frontendOrigins = (raw = process.env.FRONTEND_URL) => {
  const list = String(raw || 'http://localhost:3001')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return list.length ? list : ['http://localhost:3001'];
};
