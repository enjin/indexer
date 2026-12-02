# Enjin Indexer — AI Context

This document gives coding assistants and new contributors a reliable mental model of the repository. It supplements [README.md](README.md); source code and configuration remain authoritative when they disagree with documentation.

## Project purpose

Enjin Indexer is a TypeScript/Subsquid application that reads Enjin blockchain data, transforms Substrate calls and events into relational entities, and exposes that data through GraphQL. The same codebase supports four network profiles:

- Enjin Matrixchain
- Canary Matrixchain
- Enjin Relaychain
- Canary Relaychain

`CHAIN_NAME`, chain endpoints, archive endpoints, genesis details, and the SS58 prefix select the active profile. Network checks are centralized in `src/util/tools.ts` (`isRelay()` and `isMainnet()`). Avoid inferring the chain only from an endpoint URL or prefix.

## Runtime architecture

The deployed system has five cooperating services:

1. **Processor** — `src/main.ts` configures the Subsquid batch processor, decodes blocks, dispatches calls/events to pallet handlers, and persists entities to PostgreSQL.
2. **PostgreSQL** — stores indexed entities, chain state, events, extrinsics, and derived data through TypeORM.
3. **GraphQL API** — Subsquid's GraphQL server exposes schema entities and custom resolvers from `src/server-extension/`.
4. **Worker** — `src/worker/index.ts` runs BullMQ consumers for metadata and derived-data jobs and exposes Bull Board on port 9090.
5. **Redis** — backs BullMQ and the GraphQL dumb cache.

The GraphQL container also starts the Prometheus metrics process and decoder server. `start.sh` selects processor, GraphQL, or worker behavior through `CONTAINER_ROLE`. `docker-compose.yml` is the simplest way to run the full local topology and additionally includes Hasura.

Readable decoder requests reject teleport calls whose assets cannot be represented as one native fungible ENJ amount. The HTTP response is `422` with code `UNSAFE_TRANSACTION_VIEW`; rejection propagates through wrappers and nested batches. Raw decoding without `readable` remains available. Wallet clients must treat this response as a failed confirmation view.

The decoder service can dry-run batches against any supported network. It lazily reuses one RPC connection per requested network, preferring the deployment's configured `CHAIN_ENDPOINT` for its own `CHAIN_NAME` and the canonical public archive endpoint for other networks. Each dry-run input simulates under `system.Signed(publicKey)` unless it carries an `origin.fuelTank`, which switches the simulation to a `FuelTanks.FuelTank` origin — fuel-tank sponsored calls return `BadOrigin` under a signed origin. A sponsored call that fails inside a successful `FuelTanks.dispatch` (matrixchain 1.4.0+ includes such dispatches and the tank pays the fee) is reported as `success: false` with the wrapped call's error, read from the `FuelTanks.DispatchFailed` event in the simulation's emitted events.

Processor batch failures emit a structured `process_crash` report with block, pod, runtime, and memory context and flush both Logtail and Sentry before Subsquid terminates the process. The GraphQL server preloads the same Sentry initialization so its uncaught exceptions retain their stack traces. `start.sh` also reports unexpected processor, worker, and GraphQL exit codes after the child process stops; the GraphQL role forwards shutdown signals and terminates its metrics and decoder side processes before exiting. Exit code 137 is labeled as SIGKILL and a possible OOM, but Kubernetes pod status remains the authoritative source for `OOMKilled`.

After a successful source dry run, non-empty `forwardedXcms` trigger `dryRunXcm` on the receiving chain through the same RPC pool. Matrixchain/Relaychain routes are resolved within the requested network, using Matrixchain's on-chain parachain ID. Both runtime API errors and incomplete/failed XCM execution return the existing `success: false`/`error` response, including the destination network and instruction index when available. Further forwarded messages are checked up to 100 messages per input; unsupported routes or unavailable destination APIs fail explicitly. Calls without forwarded messages make no destination RPC requests. Each message is simulated independently against the receiving chain's state; storage effects are not shared between messages, and preflight cannot guarantee later execution or model state dependencies between deliveries.

## Main processing flow

```text
RPC / Subsquid archive
        |
        v
src/processor.config.ts  -- selects subscribed calls/events and requested fields
        |
        v
src/main.ts              -- iterates blocks, extrinsics, calls, and events
        |
        v
src/processor.handler.ts -- routes by runtime name
        |
        v
src/pallet/*             -- decodes versions and applies domain behavior
        |
        +--> PostgreSQL entities
        +--> BullMQ follow-up work
        +--> selected SNS notifications
```

Important semantics:

- The processor requests call data as well as events so failed extrinsics can still expose pallet/method/arguments.
- State-changing call handlers run only for successful calls. Do not remove that guard.
- `supportHotBlocks: true` means reorganizations and non-finalized blocks matter. Entity IDs, block hashes, and SNS reorganization handling must remain deterministic.
- `ChainInfo.finalized` is reconciled against the node's finalized head and canonical block hash for recent blocks, including heights skipped when finality advances between batches. Older stale values require the bounded `BACKFILL_CHAIN_FINALITY` validator job; it is not dispatched automatically.
- SNS carries one message per scenario. Where the chain emits a runtime-initiated variant of a user action as its own event, next to the generic one (`EphemeralTokenDestroyed` with `Burned`, `TokenReturned` with `Transferred`, `AbandonedListingReleased` with `ListingCancelled`, `OrderMatched` with `ListingFilled`) or instead of it (`ExpiredListingRemoved`, `ListingRemovedUnderMinimum`), the generic name is published with a `cause` field and the variant's data, and the variant is not published. `src/util/sns-cause.ts` holds the causes and the sibling-event lookup; `main.ts` registers each block's events before processing them.
- `Event.createdAt` is filled from the containing block timestamp only for events without an extrinsic. Events with an extrinsic use `Extrinsic.createdAt` and leave `Event.createdAt` null. The explicitly dispatched `BACKFILL_EVENT_TIMESTAMPS` job repairs only events whose timestamp and extrinsic are both null, within a bounded inclusive `fromBlock`/`toBlock` range (at most 100,000 blocks, batches of 1–5,000). It uses a unique ChainInfo height/hash-prefix match; missing or ambiguous sources remain null. Existing timestamps are preserved. No backfill is dispatched automatically.
- The Tokens worker's explicitly dispatched `BACKFILL_EPHEMERAL_EXPIRY_ACTIVITY` job repairs historical expiry burns and restores missing account activity. Pass inclusive `fromBlock` and `toBlock`, and optionally `batchSize` (1–2,000). Review the default read-only dry-run counts before sending the same range with `dryRun: false`. The job requires a unique finalized block header and an unambiguous burn/destruction pair for the same token and extrinsic. If a matching header lacks finality, verify it with `BACKFILL_CHAIN_FINALITY` and retry. If the header is absent, import it from the canonical archive before retrying. The job preserves historical snapshots already on the burn and leaves absent snapshots and the destroyed token relation empty. No job is dispatched automatically.
- Historical/warp synchronization and live processing can take different paths. The `skipSave` behavior passed to event handlers prevents duplicate historical writes in selected processors.
- Initial synchronization imports token groups, their ordered token memberships, group attributes, tokens, token accounts, and active loans from the same finalized snapshot. Attribute and token readers accept both strict pre-v6 and current encodings while the runtime's lazy migration is active. Token worker reads and the bounded token-property/loan backfill pin raw storage decoding to one finalized block. Lending storage contains only the lender and expiration, so snapshot/backfill borrowers come from the single positive-balance holder. Loan-return failure details remain on historical events rather than the current loan entity.
- Token-group membership positions are zero-based indexes in each token's on-chain `groups` list. The explicitly dispatched `SYNC_TOKEN_GROUP_POSITIONS` job accepts 1–100 full token IDs and defaults to a dry run. It reconstructs order from indexed assignment/reorder events and fills null positions only when membership sets and existing positions agree. Per-token repeatable-read transactions and conditional null-only updates allow the processor to keep running; no RPC snapshot or supplied block hash is needed. Ambiguous histories are skipped; see [the repair procedure](docs/token-group-positions.md). It never runs automatically.
- Every block is delivered so hook-driven loan clearing is observable. After ordinary events, a bounded block-hash-pinned pass checks due loans and successful retry/lifecycle candidates, removes only loans confirmed absent from token storage, and refreshes affected token-account lock fields without synthesizing returns or balance movements.
- Multi-token mint rate limits are read from storage pinned to the indexed block, including each pending change's on-chain `effectiveBlock`. Every minute, the Tokens worker applies pending changes at or below the finalized indexed height, including on quiet blocks. It replaces the configured limit and carries forward still-active usage, or clears the limit for a scheduled removal. Initial sync and storage refreshes use the same normalization when chain storage still contains a due change. Cancellations and superseding changes are read from chain storage by the regular event handlers.
- Native mint-rate events return SNS payloads through the regular processor flow. The `MultiTokens.Minted` SNS body carries `mintRateLimitStatus` as a list of observed token or collection transitions, or `null`. If a mint refresh consumes a due reopening deadline while capacity remains available, it reports that deadline in the mint status. The Matrixchain Tokens job checks the same finalized height for quiet reopening (`mintRateLimit.mintBlockedUntil`) and scheduled changes (`effectiveBlock`). It publishes `MintRateLimitAvailable` directly to SNS and clears a reopening deadline after a successful send. When a live refresh is first to settle a scheduled change, it locks the policy row and records the notification with the observing block in Redis before saving. The same Tokens job publishes `MintRateLimitChangeApplied` after that block is indexed and finalized and its hash matches the canonical chain. Only applied changes use Redis for SNS retries. The Tokens worker needs the SNS topic and credentials in its deployment configuration.
- The uncached GraphQL `mintAvailability` query reads current token supply and both mint-rate policies from one best-chain block. It mirrors runtime enforcement at that block, including lazy settlement of due changes. Raw allowances are decimal strings. Collection limits apply to new and zero-supply tokens.
- Multi-token `CollectionUpdated`, `TokenUpdated`, `CollectionAccountUpdated`, and `TokenAccountUpdated` (root force-set calls and the RepairLegacyDeposits migration) refresh the indexed record from storage at the processed block hash; a record cleared to `None` is only logged. `TokenAccountDepositUpdated` re-derives `Token.accountDepositCount` as `owner_deposit / TokenAccountDeposit + 1` from storage, because the chain also emits it for on-demand transfer deposits. Operator transfers spend the operator's token allowance unless a live collection approval covers them.
- AssetConversion (Matrixchain) moves multi-tokens balances through `fungibles` writes that emit no `Minted`/`Burned`/`Transferred`. Its events are subscribed but not persisted; after a block's events, `main.ts` re-reads the token accounts (callers, recipients and pool accounts derived from the pool id) and token supplies they touched from storage at the block hash. `TokenAccountCreated` keeps a zero balance because ordinary mints and transfers announce the amount again. `TokenCreated` and `CollectionCreated` from any other caller, or with no call (the LP collection is created by a runtime-upgrade migration), are hydrated from storage. Token storage v7 appends `creationBlock`; the token reader accepts the v6 and v7 layouts and, while v7 migrates lazily, the v6 and pre-v6 encodings.
- A fuel-tank dispatch whose inner call fails stays `success: true`; the inner error is stored in `Extrinsic.dispatchError` from `FuelTanks.DispatchFailed`. Its `fee.amount` adds the tank's `Balances.Withdraw` share and, with `paysRemainingFee`, the caller's share to the transaction-payment fee (the tip), and `fee.who` is the tank whenever it paid part of it. Identity sub-identity lists and renames follow `SubIdentitiesSet`/`SubIdentityRenamed` with `SubsOf`/`SuperOf` read at the block hash; the `set_subs`/`rename_sub` call handlers only run on runtimes that predate those events and use the call origin. `Balance.transferable` is `free - max(frozen - reserved, 0)`.
- Large writes are intentionally chunked. Keep batch size and database pressure in mind when adding per-block work.

## Repository map

| Path | Responsibility |
| --- | --- |
| `schema.graphql` | Source schema for TypeORM entities and relations |
| `src/main.ts` | Processor bootstrap and block-level orchestration |
| `src/worker/jobs/validators/governance-replay.ts` | Bounded governance-only replay launched by the validator worker job |
| `src/worker/jobs/validators/governance-snapshot.ts` | One-block finalized governance state import launched by the validator worker job |
| `src/processor.config.ts` | Subscribed events/calls, chain source, and selected fields |
| `src/processor.handler.ts` | Central call/event routing |
| `src/pallet/` | Hand-written domain processors, decoders, and pallet utilities |
| `src/type/` | Generated, version-aware Substrate runtime types |
| `typegen/` | Network metadata inputs and typegen configuration |
| `src/model/generated/` | Generated TypeORM models from `schema.graphql` |
| `src/model/overridden/` | Hand-written model overrides |
| `src/synchronize/` | Genesis, warp-sync, and derived-state synchronization |
| `src/queue/` | BullMQ queue instances, options, constants, and dispatch helpers |
| `src/worker/` | Worker bootstrap, job implementations, and processors |
| `src/server-extension/` | Custom GraphQL resolvers and query helpers |
| `src/decoder/`, `src/encoder/` | Runtime data decode/encode services |
| `src/prom-metrics/` | Prometheus registry and metric definitions |
| `db/migrations/` | TypeORM migration artifacts |
| `hasura_metadata.json` | Generated/applied Hasura metadata |
| `lib/` | Ignored JavaScript build output |

## Pallet organization and compatibility

The indexer handles both common and chain-specific pallets. Common examples include balances, identity, multi-tokens, marketplace, and fuel tanks. Relay-specific behavior includes staking, nomination pools, stake exchange, im-online, and XCM. Matrix-specific behavior includes claims and Matrix utility behavior.

Runtime upgrades are represented by version-aware definitions under `src/type/`. Pallet processors typically normalize multiple historical event shapes into the current database model. When changing a decoder:

- inspect every supported runtime variant for that event/call;
- preserve historical indexing and replay behavior;
- distinguish Matrixchain from Relaychain cases explicitly;
- use exhaustive matching where the surrounding code does;
- preserve `bigint` until a schema/API boundary deliberately serializes it.

Adding a type definition alone does not index it. The subscription, handler route, processor, schema/model, and migration layers may all need coordinated updates.

Canary Matrixchain 1041 uses new fuel-tank and nested-call codecs. Its marketplace no longer stores `PendingActivations`; listing refreshes read activation heights from `PriceLevelQueues` at the processed block hash, while 1040 retains its original reader. Because storage v9 emits nothing when a start block passes, the processor also promotes `PendingActivation` listings whose `startBlock` is at or below the last height of each batch to `Indexed`. The `INVALIDATE_LISTINGS` job only flags lapsed auctions/offers as expired; terminal listing statuses come from the chain's own `AuctionFinalized`, `ExpiredListingRemoved`, and `ListingCancelled` events. Phantom attribute-deposit migration events are explicitly excluded from indexing.

## Data model and schema workflow

`schema.graphql` defines the persisted entity model. The generated classes in `src/model/generated/` should be considered disposable output.

For a schema change:

```bash
pnpm run schema:codegen
pnpm run build
pnpm run db:generate
```

Inspect the generated model and migration, especially nullability, indexes, unique constraints, relation ownership, defaults, destructive column changes, and backfill requirements. Apply a migration only against the intended local database:

```bash
pnpm run db:migrate
```

The migration command uses `src/migrate.ts` and commits each migration independently. A migration that must use PostgreSQL operations forbidden inside a transaction, such as `CREATE INDEX CONCURRENTLY`, must declare `transaction = false` and remain retry-safe if it completes only partially.

The current `schema:generate` package script references `hasura:regenerate`, while the defined script is named `schema:regenerate`. Until those names are aligned, run the individual schema/codegen/build/Hasura commands deliberately rather than relying on `schema:generate`.

## Chain metadata and type generation

Metadata JSONL files exist for Enjin/Canary and Matrix/Relay networks. All supported networks must remain represented so a type generation update does not silently drop historical or alternate-network types.

Typical workflow:

```bash
pnpm run metadata:fetch
pnpm run metadata:typegen
pnpm run build
```

`metadata:fetch` contacts remote archive RPC endpoints and replaces metadata files. Review the resulting diff; do not run it merely to fix formatting or an unrelated build. `metadata:typegen` merges network metadata before running Subsquid typegen.

## Queues and derived data

The processor dispatches asynchronous work for accounts, balances, collections, listings, metadata, nomination pools, tokens, traits, and validators. Queue definitions live under `src/queue/`; worker processors and jobs live under `src/worker/`.

Queue code must be safe under retries and multiple replicas. BullMQ owns stalled-job recovery. Startup code intentionally does not clean all active jobs because another replica may still hold their locks. Repeatable refresh dispatchers use stable deduplication IDs with unique physical job IDs so retained terminal jobs do not block future work. Pending refreshes coalesce; updates during active work retain one latest-payload follow-up. Already-active legacy fixed-ID jobs finish under their original coalescing behavior. Keep writes idempotent, batches bounded, and retry behavior explicit.

During initial synchronization, selected queues are paused and later resumed. Changes to synchronization or processor error handling must preserve queue recovery so queues are not left permanently paused.

## GraphQL and server extensions

Subsquid exposes persisted entities from the schema. Custom API operations live in `src/server-extension/`; resolver classes are collected in `src/server-extension/resolvers/index.ts`.

Some extensions enqueue refresh/import work, and others execute database queries. Changes here should account for:

- query cost and pagination on large indexed tables;
- validation and authorization expectations of the existing resolver;
- SQL parameterization and GraphQL enum/input validation;
- cache behavior and stale derived data;
- SSRF controls for metadata URLs and other remote resources.

## Configuration

Configuration is loaded from environment variables in `src/util/config.ts`. `.env.example` contains safe placeholders; `.env` is local and ignored.

Core local dependencies are PostgreSQL 16 and Redis 7. The application defaults target Enjin Matrixchain, but explicit environment configuration is preferable for any data-affecting work. When running application processes on the host while databases run in Docker, use host-reachable values such as `DB_HOST=localhost` and `REDIS_URL=redis://localhost:6379`; the example's Docker service names resolve only inside the Compose network.

Never log, document, or commit real values for Sentry, AWS/SNS, Logtail, Pinata, Hasura admin secrets, archive API keys, or marketplace credentials.

## Development commands

Install and build:

```bash
pnpm install
pnpm run build
```

Run individual TypeScript entry points in development:

```bash
pnpm run dev:processor
pnpm run dev:worker
pnpm run dev:decoder
pnpm run dev:metris
```

Governance subscriptions add queryable referendum, voting, fellowship, treasury, and whitelist entities. For an existing database, import current finalized RPC storage first with the explicitly dispatched `IMPORT_GOVERNANCE_STATE` validator job; see [docs/governance-indexing.md](docs/governance-indexing.md). Historical activity and records removed from storage require a later bounded replay. Dispatch `BACKFILL_GOVERNANCE` with an explicitly verified chain, genesis hash, finalized block range, historical-state-capable RPC endpoint, and database target. Both jobs use their own processor cursor schema and should not run concurrently with the live processor against the same governance tables.

`dev:metris` is the existing script name despite the spelling. The quickest full environment remains:

```bash
docker compose up -d
```

This can consume substantial local resources because PostgreSQL is configured with large shared memory and buffers.

## Quality checks

CI builds on Node.js 24 and runs ESLint and Prettier checks. Use:

```bash
pnpm test
pnpm run ci:lint
pnpm run ci:prettier
pnpm run build
```

`pnpm run lint` and `pnpm run prettier` are auto-fixing commands. Markdown, generated models/types, migrations, and several integration-heavy directories are excluded from some formatting or lint rules, so a passing check does not replace focused review.

The Node test suite includes focused runtime-codec and processor fixtures. For storage, queue, or migration changes, supplement it proportionally with a local recorded-block replay, a focused GraphQL query, a queue job run, or migration inspection, and record what was exercised.

## High-risk areas

- **Schema and migrations:** accidental drops, nullability changes, and expensive backfills affect large databases.
- **Replays and reorganizations:** non-idempotent writes can duplicate balances, listings, notifications, or derived statistics.
- **Numeric precision:** chain values routinely exceed JavaScript's safe integer range.
- **Runtime compatibility:** code that works on the latest Matrix runtime may break historical blocks or Relaychain.
- **Queue coordination:** clearing locks or active jobs can corrupt work owned by another replica.
- **Remote metadata:** user-controlled URLs must continue through SSRF and size/type protections.
- **Database wipes:** `db:wipe`, `TRUNCATE_DATABASE=true`, and `refresh-db.sh` are destructive and require an explicitly confirmed local target.

## Keeping this context current

Update this document when the runtime topology, core event flow, supported networks, generated-code boundaries, or development commands change. Keep detailed feature behavior close to the relevant code; this file should remain a map, not a second implementation specification.
