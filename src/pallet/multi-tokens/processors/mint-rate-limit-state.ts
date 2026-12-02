import type { FindOneOptions } from 'typeorm'
import {
    Collection,
    MintRateLimit as MintRateLimitModel,
    MintRateLimitState as MintRateLimitStateModel,
    MintRateWindow as MintRateWindowModel,
    PendingMintRateLimitChange as PendingMintRateLimitChangeModel,
    Token,
} from '~/model'
import type { CommonContext } from '~/contexts'
import { MintRateLimit, MintRateLimitState, MintRateWindow } from '~/pallet/common/types'
import {
    mintRateLimitChangeApplied,
    mintRateLimitQuietReopening,
    mintRateLimitSlotLength,
    mintRateLimitUsageAtBlock,
} from '~/pallet/multi-tokens/mint-rate-limit-notifications'
import { MINT_RATE_BUCKETS } from '~/pallet/multi-tokens/storage/mint-rate-limit'
import {
    appliedNotifications,
    preserveAppliedNotification,
    type MintRateLimitObservation,
} from '~/queue/tokens/mint-rate-limit-applied'

const BUCKETS = BigInt(MINT_RATE_BUCKETS)

function carryWindow(window: MintRateWindow, oldPeriod: bigint, newPeriod: bigint, height: bigint): MintRateWindow {
    const carried = mintRateLimitUsageAtBlock(window, oldPeriod, height)
    const lastSlot = height / mintRateLimitSlotLength(newPeriod)
    const buckets = Array<bigint>(MINT_RATE_BUCKETS).fill(0n)
    buckets[Number(lastSlot % BUCKETS)] = carried
    return { lastSlot, buckets }
}

export function toMintRateLimitModel(limit: MintRateLimit): MintRateLimitModel {
    return new MintRateLimitModel({
        period: limit.period,
        max: limit.max,
    })
}

export async function refreshMintRateLimitState(
    ctx: CommonContext,
    entity: Collection | Token,
    state: MintRateLimitState | undefined,
    block: MintRateLimitObservation
): Promise<MintRateLimitStateModel | null> {
    const height = BigInt(block.height)
    let previous = entity.mintRateLimit
    if (previous?.pending && previous.pending.effectiveBlock <= height) {
        const notifications = await appliedNotifications()
        if (notifications) {
            // Read under the same row lock as the worker so only one path captures this pending policy.
            const options = {
                where: { id: entity.id },
                select: { id: true, mintRateLimit: true },
                lock: { mode: 'pessimistic_write' },
            } satisfies FindOneOptions<Collection | Token>
            const current = await ctx.store.findOne<Collection | Token>(
                entity instanceof Token ? Token : Collection,
                options
            )
            previous = current?.mintRateLimit
            const pending = previous?.pending
            if (pending && pending.effectiveBlock <= height) {
                const [collectionId, tokenId] = entity.id.split('-')
                const event = mintRateLimitChangeApplied(
                    { collectionId, tokenId },
                    pending.effectiveBlock,
                    pending.newLimit ?? null
                )
                await preserveAppliedNotification(notifications, event, block)
            }
        }
    }
    return toMintRateLimitStateModel(state, block.height, previous?.mintBlockedUntil)
}

export function toMintRateLimitStateModel(
    state: MintRateLimitState | MintRateLimitStateModel | undefined,
    indexedHeight: number,
    previousBlockedUntil?: bigint | null
): MintRateLimitStateModel | null {
    if (!state) return null

    const height = BigInt(indexedHeight)
    const settled = state.pending && state.pending.effectiveBlock <= height ? state.pending : null
    const limit = settled ? settled.newLimit : state.limit
    if (!limit) return null

    const pending = settled ? null : state.pending
    const window = settled ? carryWindow(state.window, state.limit.period, limit.period, height) : state.window
    const indexed = new MintRateLimitStateModel({
        limit: toMintRateLimitModel(limit),
        window: new MintRateWindowModel({ lastSlot: window.lastSlot, buckets: window.buckets }),
        pending: pending
            ? new PendingMintRateLimitChangeModel({
                  newLimit: pending.newLimit ? toMintRateLimitModel(pending.newLimit) : null,
                  effectiveBlock: pending.effectiveBlock,
              })
            : null,
    })
    if (
        previousBlockedUntil != null &&
        previousBlockedUntil <= height &&
        mintRateLimitQuietReopening(indexed, previousBlockedUntil - 1n) === previousBlockedUntil
    ) {
        indexed.mintBlockedUntil = previousBlockedUntil
    } else {
        indexed.mintBlockedUntil = mintRateLimitQuietReopening(indexed, height)
    }
    return indexed
}
