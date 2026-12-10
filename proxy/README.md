# muni-511-proxy

Cloudflare Worker that sits between the two arrival-time apps and 511.org, so
the 511 API key is a Worker secret instead of text in a public `script.js`.

Used by:

- `conceitedengineering/MUNI` (https://conceitedengineering.github.io/MUNI/)
- `conceitedengineering/TTT` (https://conceitedengineering.github.io/TTT/)

## What it does

```text
GET /StopMonitoring?agency=SF&stopCode=14128
```

returns 511's `StopMonitoring` JSON for that stop, unchanged apart from the
byte-order mark being removed. `GET /` is a health check that reports whether
the secret is set (it never returns the secret).

Everything else is refused before 511 is contacted:

| Request | Response |
| --- | --- |
| Any method other than `GET` | `405` |
| Any path other than `/` or `/StopMonitoring` | `404` |
| `agency` other than `SF` | `400` |
| Missing, repeated or non-numeric `stopCode` | `400` |
| `stopCode` not in the allowlist | `403` |
| 511 unreachable, erroring or returning non-JSON | `502` (status code only, never 511's body) |

Query parameters other than `stopCode` are dropped, not forwarded.

Allowed stops (edit `ALLOWED_STOP_CODES` in [src/proxy.js](src/proxy.js) to change):

| Stop | Used for |
| --- | --- |
| 14128 | MUNI: 19 outbound (also the Chrome new-tab extension) |
| 13507 | MUNI: 48 outbound (also the Chrome new-tab extension) |
| 14437 | MUNI: 19 inbound |
| 13477 | MUNI: 48 inbound |
| 15554 | MUNI: 14 / 49 card shown with 48 inbound |
| 17355 | TTT: T outbound |
| 17873 | TTT: T inbound |
| 17526 | TTT: top strip, outbound |
| 13435 | TTT: top strip, inbound |

Responses are cached per stop for 25 seconds (Cache API plus an in-memory copy,
and simultaneous requests for one stop share a single upstream call), so repeat
taps do not spend the 511 quota of 60 requests per hour.

CORS headers are sent only to the origins in `ALLOWED_ORIGINS`
(`wrangler.jsonc`, comma-separated; default `https://conceitedengineering.github.io`).
The apps make plain `GET` requests, so no preflight is involved.

The proxy is public: anyone can ask it for the nine stops above. What it
removes is the ability to take the key and use it elsewhere.

## Set the secret

Get a token at https://511.org/open-data/token, then from this folder:

```bash
npx wrangler secret put API_KEY_511
```

Paste the token when prompted. It is stored by Cloudflare and is not written to
any file in this repo.

## Deploy

```bash
npx wrangler login
```

```bash
npx wrangler deploy
```

`wrangler deploy` prints the Worker URL (`https://muni-511-proxy.<account>.workers.dev`).
That URL must match `PROXY_BASE_URL` at the top of `script.js` in both apps.

Check it:

```bash
curl -s https://muni-511-proxy.<account>.workers.dev/
```

```bash
curl -s "https://muni-511-proxy.<account>.workers.dev/StopMonitoring?agency=SF&stopCode=14128" | head -c 200
```

## Rotating the key

Request a new token from 511.org and run `npx wrangler secret put API_KEY_511`
again. It takes effect immediately; the apps need no change.

## Local development

Create `proxy/.dev.vars` (gitignored) with:

```text
API_KEY_511=<your token>
ALLOWED_ORIGINS=http://localhost:8000
```

```bash
npx wrangler dev
```

## Tests

No dependencies, just Node 20+:

```bash
npm test
```

They cover the allowlist, method/path/agency checks, key non-disclosure
(success, upstream error, thrown fetch, echoed key), BOM stripping, caching
and CORS.

## Using it from the Chrome new-tab extension

Stops 14128 and 13507 are already allowed. Either add the Worker URL to the
extension's `host_permissions`, or add the extension's
`chrome-extension://<id>` origin to `ALLOWED_ORIGINS`.
