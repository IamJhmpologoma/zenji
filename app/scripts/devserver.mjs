// Local stand-in for Vercel: serves public/ and routes /api/<name> to api/<name>.js handlers.
import http from 'http'; import fs from 'fs'; import path from 'path';
// Put your devnet/localnet keypairs in .env.json (never commit it). See README.
const env = JSON.parse(fs.readFileSync(new URL('../.env.json', import.meta.url)));
Object.assign(process.env, env, { SOLANA_RPC: process.env.SOLANA_RPC || 'http://127.0.0.1:8899', PUBLIC_RPC: process.env.PUBLIC_RPC || 'http://127.0.0.1:8899', RESERVE_USDC: '3000' });
const root = new URL('..', import.meta.url).pathname;
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    try { const mod = await import(path.join(root, 'api', u.pathname.slice(5) + '.js')); await mod.default(req, res); }
    catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: String(e) })); }
    return;
  }
  const f = path.join(root, 'public', u.pathname === '/' ? 'index.html' : u.pathname);
  if (!fs.existsSync(f)) { res.statusCode = 404; return res.end('nf'); }
  res.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); res.end(fs.readFileSync(f));
}).listen(3000, () => console.log('dev server :3000'));
