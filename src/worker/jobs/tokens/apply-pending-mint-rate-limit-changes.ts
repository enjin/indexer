import type { Job } from 'bullmq'
import type { EntityManager } from 'typeorm'
import { connectionManager } from '~/contexts'
import { MintRateLimitState } from '~/model'
import {
    mintRateLimitAvailable,
    mintRateLimitChangeApplied,
    mintRateLimitQuietReopening,
} from '~/pallet/multi-tokens/mint-rate-limit-notifications'
import { toMintRateLimitStateModel } from '~/pallet/multi-tokens/processors/mint-rate-limit-state'
import {
    appliedNotifications,
    type AppliedNotificationPayload,
    type AppliedNotifications,
} from '~/queue/tokens/mint-rate-limit-applied'
import { finalizedIndexedHeight } from '~/util/finalized-indexed-height'
import Rpc from '~/util/rpc'
import { Sns } from '~/util/sns'
import { logDebug } from '~/worker/utils'

const BATCH_SIZE = 1000
const REOPENING_BATCH_SIZE = 100
const SUBJECT_TABLES = ['token', 'collection'] as const

type QueryManager = Pick<EntityManager, 'query'>
type ChangeManager = QueryManager & {
    transaction<R>(apply: (transaction: QueryManager) => Promise<R>): Promise<R>
}
type SubjectTable = (typeof SUBJECT_TABLES)[number]

async function publishQuietReopenings(manager: ChangeManager, height: number): Promise<Error | undefined> {
    let failure: Error | undefined
    const sns = Sns.getInstance()
    for (const table of SUBJECT_TABLES) {
        const error = await manager.transaction(async (transaction) => {
            const rows = await transaction.query<{ id: string; state: unknown }[]>(
                `SELECT id, mint_rate_limit AS state FROM "${table}"
                 WHERE (mint_rate_limit #>> '{mintBlockedUntil}') IS NOT NULL
                   AND (mint_rate_limit #>> '{mintBlockedUntil}')::bigint <= $1
                   AND (mint_rate_limit #>> '{mintBlockedUntil}')::bigint >
                       COALESCE((SELECT state_block FROM config WHERE id = '0'), 0)
                 ORDER BY (mint_rate_limit #>> '{mintBlockedUntil}')::bigint, id
                 LIMIT $2
                 FOR UPDATE SKIP LOCKED`,
                [height, REOPENING_BATCH_SIZE]
            )
            const completed: string[] = []
            let failed: Error | undefined
            for (const { id, state } of rows) {
                try {
                    const indexed = new MintRateLimitState(undefined, state)
                    const block = indexed.mintBlockedUntil
                    if (block == null) continue
                    if (mintRateLimitQuietReopening(indexed, block - 1n) === block) {
                        const [collectionId, tokenId] = id.split('-')
                        const event = mintRateLimitAvailable({ collectionId, tokenId }, block, indexed.limit)
                        if (!(await sns.sendFinalized(event, block))) continue
                    }
                    completed.push(id)
                } catch (error) {
                    failed ??= error instanceof Error ? error : new Error(String(error))
                }
            }
            if (completed.length > 0) {
                await transaction.query(
                    `UPDATE "${table}" SET mint_rate_limit = mint_rate_limit - 'mintBlockedUntil' WHERE id = ANY($1::varchar[])`,
                    [completed]
                )
            }
            return failed
        })
        failure ??= error
    }
    return failure
}

async function applyBatch(
    manager: ChangeManager,
    table: SubjectTable,
    height: number,
    notifications?: AppliedNotifications
): Promise<number> {
    return manager.transaction(async (transaction) => {
        const due = await transaction.query<{ id: string; state: unknown }[]>(
            `SELECT id, mint_rate_limit AS state FROM "${table}"
             WHERE (mint_rate_limit #>> '{pending,effectiveBlock}')::bigint <= $1
               AND (mint_rate_limit #>> '{pending,effectiveBlock}') IS NOT NULL
             ORDER BY (mint_rate_limit #>> '{pending,effectiveBlock}')::bigint
             LIMIT $2
             FOR UPDATE SKIP LOCKED`,
            [height, BATCH_SIZE]
        )
        if (!due.length) return 0

        const rows = due.map(({ id, state }) => {
            const before = new MintRateLimitState(undefined, state)
            return { id, before, state: toMintRateLimitStateModel(before, height) }
        })
        await transaction.query(
            `UPDATE "${table}" AS target SET mint_rate_limit = changes.state
             FROM jsonb_to_recordset($1::jsonb) AS changes (id text, state jsonb)
             WHERE target.id = changes.id`,
            [JSON.stringify(rows.map(({ id, state }) => ({ id, state })))]
        )

        if (notifications) {
            const payloads: Record<string, string> = {}
            for (const { id, before } of rows) {
                const [collectionId, tokenId] = id.split('-')
                const pending = before.pending
                if (!pending) continue
                const event = mintRateLimitChangeApplied(
                    { collectionId, tokenId },
                    pending.effectiveBlock,
                    pending.newLimit ?? null
                )
                payloads[event.id] = JSON.stringify(event)
            }
            // Keep the effective-block SNS payload retryable before clearing the pending policy.
            if (Object.keys(payloads).length > 0) await notifications.client.hset(notifications.key, payloads)
        }
        return rows.length
    })
}

async function publishAppliedChanges(
    manager: QueryManager,
    height: number,
    { client, key, observationsKey }: AppliedNotifications
): Promise<void> {
    const failures: string[] = []
    const canonicalHashes = new Map<number, string>()
    const published = new Set<string>()
    const [applied, observed] = await Promise.all([client.hgetall(key), client.hgetall(observationsKey)])
    for (const [field, raw] of Object.entries({ ...applied, ...observed })) {
        try {
            const payload = JSON.parse(raw) as AppliedNotificationPayload
            const event = 'observation' in payload ? payload.event : payload
            const storageKey = 'observation' in payload ? observationsKey : key
            if (published.has(event.id)) {
                await client.hdel(storageKey, field)
                continue
            }
            const { collectionId, tokenId, effectiveBlock } = event.body
            const block = BigInt(String(effectiveBlock))
            if (block > BigInt(height)) continue
            if ('observation' in payload) {
                const { height: observedHeight, hash } = payload.observation
                if (observedHeight > height) continue
                if ((await canonicalHash(observedHeight, canonicalHashes)) !== hash) {
                    await client.hdel(storageKey, field)
                    continue
                }
            } else {
                const table = tokenId == null ? 'collection' : 'token'
                const id = tokenId == null ? String(collectionId) : `${String(collectionId)}-${String(tokenId)}`
                const [current] = await manager.query<{ pending: string | null }[]>(
                    `SELECT mint_rate_limit #>> '{pending,effectiveBlock}' AS pending FROM "${table}" WHERE id = $1`,
                    [id]
                )
                // Another worker can see the payload before the policy transaction commits.
                if (current?.pending === effectiveBlock) continue
            }
            if (await Sns.getInstance().sendFinalized(event, block)) {
                published.add(event.id)
                await client.hdel(storageKey, field)
            }
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error))
        }
    }
    if (failures.length > 0) throw new Error(`Failed to publish applied mint rate limit changes (${failures[0]})`)
}

async function canonicalHash(height: number, hashes: Map<number, string>): Promise<string> {
    const cached = hashes.get(height)
    if (cached) return cached
    const { api } = await Rpc.getInstance()
    const hash = await api.rpc.chain.getBlockHash.raw<string | null>(height)
    if (!hash || /^0x0*$/.test(hash)) throw new Error(`Canonical block ${height} is unavailable`)
    hashes.set(height, hash)
    return hash
}

export async function applyPendingMintRateLimitChanges(job: Job, manager?: ChangeManager): Promise<void> {
    const em = manager ?? (await connectionManager())
    const height = await finalizedIndexedHeight(em)
    if (height === null) return
    const notifications = await appliedNotifications()
    // Reopening can precede a scheduled policy change within the same minute.
    const reopeningFailure = notifications
        ? await publishQuietReopenings(em, height).catch((error: unknown) =>
              error instanceof Error ? error : new Error(String(error))
          )
        : undefined

    // The status table tracks the finalized indexed head. Hot blocks are tracked separately.
    for (const table of SUBJECT_TABLES) {
        let applied = 0
        for (;;) {
            const count = await applyBatch(em, table, height, notifications)
            applied += count
            if (count < BATCH_SIZE) break
        }
        if (applied) logDebug(`Applied ${applied} mint rate limit changes to ${table} through block ${height}`, job)
    }
    if (notifications) await publishAppliedChanges(em, height, notifications)
    if (reopeningFailure) throw reopeningFailure
}
