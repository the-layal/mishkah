# Quiet Lamp Companion

A calm mobile-first companion page for an ambient lamp that supports daily prayer and athkar reminders.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/quiet-lamp` — PWA companion interface
- `artifacts/api-server/src/routes/lamp.ts` — settings, history, and ESP32 sync API
- `lib/api-spec/openapi.yaml` — source of truth for API contracts
- `lib/db/src/schema/lamp.ts` — persistent lamp settings and completion history

## Architecture decisions

- Keep lamp state and completion history in the shared PostgreSQL database.
- Fetch prayer schedules from AlAdhan using the saved location and calculation method.

## Product

The companion shows prayer and athkar windows, configures lamp colors and behavior, records completion history, and exposes a compact state API for an ESP32 lamp.

## User preferences

- Keep the interface clean, minimal, unobtrusive, and companion-like.
- Avoid excessive text and overused fonts.

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
