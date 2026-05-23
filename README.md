# Velox Auctions

Enterprise-level vehicle auction marketplace built for Cloudflare Pages, Workers, D1, KV, and R2.

## What is included

- Production React + TypeScript frontend with premium marketplace UX
- Cloudflare Worker API for inventory search, bid placement, rate limiting, and import preview
- D1 schema for users, vehicles, auctions, bids, watchlists, transactions, notifications, images, specs, shipping quotes, saved searches, and admin logs
- R2-compatible image architecture with CDN-ready URLs
- KV-backed rate limiting and short-lived auction/import cache
- SEO assets: metadata, sitemap, robots, canonical URL, manifest, security headers
- Responsive public homepage, marketplace, vehicle detail, buyer dashboard, admin panel, import workflow, and auth/KYC portal

## Local development

```bash
npm install
npm run dev
```

Build:

```bash
npm run build
```

D1 migration:

```bash
wrangler d1 execute VELOX_DB --local --file=./db/schema.sql
```

Cloudflare Pages deployment:

```bash
npm run build
wrangler pages deploy dist
```

## Cloudflare bindings

Configure these bindings in Cloudflare:

- `DB`: D1 database for relational marketplace data
- `CACHE`: KV namespace for rate limits, auction snapshots, search cache, and import previews
- `VEHICLE_IMAGES`: R2 bucket for original and optimized vehicle media

## Architecture

```mermaid
flowchart LR
  User["Buyer / Seller / Admin"] --> Pages["Cloudflare Pages React App"]
  Pages --> Worker["Cloudflare Worker API"]
  Worker --> D1["D1: users, vehicles, auctions, bids"]
  Worker --> KV["KV: rate limits, live bid snapshots"]
  Worker --> R2["R2: vehicle images and import media"]
  Worker --> Email["Email / Push / SMS providers"]
```

## Security model

- Rate limiting at the Worker edge
- Role-protected admin routes
- CSRF token header support for mutating requests
- Server-side bid increment validation
- Anti-sniping extension logic
- Audit logging tables for administrative actions
- KYC and verification states designed into user records

## Next production steps

- Connect real auth provider or Workers-native session implementation
- Add Durable Objects for fully live auction rooms at very high bid concurrency
- Wire R2 signed uploads and image transformation variants
- Add payment provider webhooks for deposits, escrow, and invoices
- Seed D1 with real vehicle imports and schedule background import jobs
