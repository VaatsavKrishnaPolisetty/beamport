# BeamPort

Path-based localhost tunnels. Visitors open `https://<relay-host>/t/<tunnel-id>/`. There is no wildcard DNS and no paid custom domain: the relay is a normal Node web service, and this landing page is static.

```
browser  --HTTP-->  relay /t/<id>/...  --WebSocket-->  CLI  --HTTP-->  127.0.0.1:<port>
```

The CLI speaks only to `127.0.0.1`. Response bodies travel as base64 so images, fonts, and other binary files stay intact. HTML responses get root-relative `href`, `src`, `action`, `srcset`, and CSS `url()` values rewritten onto `/t/<id>/`, and external stylesheets get the same `url()` and `@import` rewriting.

## Run locally (three terminals)

From the repo root.

**Terminal 1, relay**

```bash
cd server
npm install
npm start
```

The relay listens on `PORT` or **4000**. Health check: [http://localhost:4000/health](http://localhost:4000/health).

**Terminal 2, your app**

```bash
# whatever you already use, for example:
npm start
```

**Terminal 3, CLI**

```bash
cd cli
npm install
node bin/beamport.js --port 3000
```

Open the printed URL, shaped like `http://localhost:4000/t/<id>/`.

PowerShell is the same flow; use `cd server` and `node .\bin\beamport.js --port 3000`.

### CLI flags

| Flag | Meaning |
| --- | --- |
| `--port`, `-p` | Local port to forward. Required. |
| `--server`, `-s` | Relay WebSocket URL. Default `ws://localhost:4000`, or `BEAMPORT_SERVER`. |
| `--subdomain` | Optional tunnel id, 3–40 letters, numbers, and hyphens. |

```bash
node bin/beamport.js --port 3000 --subdomain beam1 --server wss://your-relay.example
```

Ctrl+C closes the tunnel. If the socket drops, the CLI retries with backoff. A duplicate or invalid id stops instead of retrying, and the terminal prints the reason.

`npx beamport --port 3000` is the same CLI after the `cli` package is published to npm. This repo keeps that package private so a local `npx` will not resolve it yet.

## Deploy the relay to Render (free)

The root [`render.yaml`](render.yaml) is a Blueprint for the `server` directory. Render injects `PORT`; the process reads it. Free web services spin down after 15 minutes without inbound HTTP or WebSocket traffic, then take about a minute to wake. While the CLI is connected it sends a heartbeat every 25 seconds, which is inbound WebSocket traffic, and the relay pings the socket on the same interval so idle proxies are less likely to drop it.

1. Push this repo to GitHub.
2. In the [Render dashboard](https://dashboard.render.com/), choose **New → Blueprint** and select the repo.
3. Click **Apply**. When the deploy is live, copy the `https://….onrender.com` URL.

If the service name `beamport-relay` is already taken, rename it in `render.yaml` and apply again.

Manual equivalent: **New → Web Service**, root directory `server`, runtime Node, build command `npm install`, start command `node src/index.js`, instance type **Free**, health check path `/health`.

Point the CLI at the deployed host:

```bash
node bin/beamport.js --port 3000 --server wss://beamport-relay.onrender.com
```

The public page is then `https://beamport-relay.onrender.com/t/<id>/`.

Koyeb's free tier can run the same service from [`server/Dockerfile`](server/Dockerfile). It must use the platform `PORT`; the image does.

## Deploy the landing page

The site is [`web/`](web): `index.html`, `style.css`, and `app.js`, with Tailwind loaded from the CDN. There is no build step.

### Vercel

1. Import the GitHub repo.
2. Set **Root Directory** to `web`. Framework preset **Other**. Leave the build command empty. Output is the same directory.
3. Deploy, then put your Render URL in the page's **Relay URL** field. The badge calls `<relay>/health` and shows tunnel count and latency.

### GitHub Pages

GitHub's "deploy from a branch" option only serves `/` or `/docs`, so [`.github/workflows/pages.yml`](.github/workflows/pages.yml) publishes the `web` folder.

1. In the repo, open **Settings → Pages → Build and deployment**, and set **Source** to **GitHub Actions**.
2. Push to `main` (or run the **Deploy web to GitHub Pages** workflow).
3. Open the Pages URL. Relative asset paths work because `web/` is the site root.

## Limits

These are in-memory guards so a free 512 MB instance stays up:

- 10 MB request and response bodies
- 300 HTTP requests per minute per IP, 30 new WebSocket registrations per minute per IP
- 200 tunnels total, 8 per IP, 8 in-flight proxied requests
- 30 second upstream timeout, then `504 Gateway Timeout`

Tunnel ids are the public URL. On a shared relay, treat them as unlisted links, not credentials.

## Layout

```
server/     Express + ws relay, Dockerfile, render.yaml
cli/        beamport client (dependency: ws)
web/        static portal
render.yaml Blueprint for Render
```
