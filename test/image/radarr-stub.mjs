// A stand-in Radarr with a large library: the recorded films, repeated with their own ids and titles.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const FILMS = 5000;
const recorded = JSON.parse(readFileSync('/stub/movie.json', 'utf8'));
const library = JSON.stringify(
    Array.from({ length: FILMS }, (_, i) => ({
        ...recorded[i % recorded.length],
        id: i + 1,
        tmdbId: 1_000_000 + i,
        imdbId: `tt${9_000_000 + i}`,
        title: `${recorded[i % recorded.length].title} ${i + 1}`
    }))
);

createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(req.url.split('?')[0] === '/api/v3/movie' ? library : '[]');
}).listen(7878);
