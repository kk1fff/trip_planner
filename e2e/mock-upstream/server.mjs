// Deterministic stand-in for Nominatim + OSRM so e2e never touches the network.
import http from 'node:http';

const PLACES = {
  'tokyo tower': { display_name: 'Tokyo Tower, Minato City, Tokyo, Japan', lat: '35.658581', lon: '139.745438' },
  'senso-ji': { display_name: 'Senso-ji, Asakusa, Taito City, Tokyo, Japan', lat: '35.714765', lon: '139.796655' },
  'shibuya crossing': { display_name: 'Shibuya Crossing, Shibuya City, Tokyo, Japan', lat: '35.659482', lon: '139.700464' },
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://mock');
  res.setHeader('Content-Type', 'application/json');
  console.log(`${req.method} ${req.url}`);

  if (url.pathname === '/health') return void res.end('{"ok":true}');

  if (url.pathname === '/search') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const hits = Object.entries(PLACES).filter(([k]) => q && (k.includes(q) || q.includes(k))).map(([, v]) => v);
    if (q === 'upstream-error') {
      res.statusCode = 500;
      return void res.end('{"error":"boom"}');
    }
    return void res.end(JSON.stringify(hits));
  }

  // /route/v1/<profile>/<lng,lat;lng,lat;...>
  const m = /^\/route\/v1\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (m) {
    const coords = decodeURIComponent(m[2]).split(';').map((p) => p.split(',').map(Number));
    if (coords.length < 2 || coords.some((c) => c.length !== 2 || c.some(Number.isNaN))) {
      res.statusCode = 400;
      return void res.end('{"code":"InvalidQuery"}');
    }
    let meters = 0;
    for (let i = 1; i < coords.length; i++) {
      const [x1, y1] = coords[i - 1];
      const [x2, y2] = coords[i];
      meters += Math.hypot((x2 - x1) * 91000, (y2 - y1) * 111000);
    }
    const speed = m[1] === 'foot' ? 1.4 : m[1] === 'bike' ? 4.5 : 11;
    return void res.end(
      JSON.stringify({ code: 'Ok', routes: [{ distance: Math.round(meters), duration: Math.round(meters / speed), geometry: { type: 'LineString', coordinates: coords } }] })
    );
  }

  res.statusCode = 404;
  res.end('{}');
});

server.listen(Number(process.env.PORT || 4000), '0.0.0.0', () => console.log('mock upstream listening'));
