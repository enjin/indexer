import 'reflect-metadata'
import { Arg, Field, Info, ObjectType, Query, Resolver } from 'type-graphql'
import type { MintRateLimitState } from '~/pallet/common/types'
import { mintRateLimitAvailableAt, mintRateLimitRemaining } from '~/pallet/multi-tokens/mint-rate-limit-notifications'
import { readMintAvailabilitySnapshot } from '~/pallet/multi-tokens/storage/mint-availability'

const MAX_ID = (1n << 128n) - 1n

function parseId(value: string): bigint {
    if (!/^\d{1,39}$/.test(value)) throw new Error('Expected an unsigned decimal mint ID')
    const id = BigInt(value)
    if (id > MAX_ID) throw new Error('Mint ID exceeds the supported range')
    return id
}

@ObjectType()
class MintRateAvailability {
    @Field(() => Boolean)
    isMintBlocked!: boolean

    @Field(() => String, { description: 'The remaining allowance in raw mint units.' })
    remainingAllowance!: string

    @Field(() => String, { nullable: true, description: 'The block when the exhausted window naturally reopens.' })
    mintBlockedUntil!: string | null

    @Field(() => String, { nullable: true })
    pendingEffectiveBlock!: string | null
}

@ObjectType()
class MintAvailability {
    @Field(() => String)
    blockNumber!: string

    @Field(() => MintRateAvailability, { nullable: true })
    token!: MintRateAvailability | null

    @Field(() => MintRateAvailability, { nullable: true })
    collection!: MintRateAvailability | null
}

function availability(state: MintRateLimitState | undefined, block: bigint): MintRateAvailability | null {
    if (!state) return null

    const { pending } = state
    const due = pending && pending.effectiveBlock <= block ? pending : undefined
    const replacement = due?.newLimit
    if (due && !replacement) return null

    // The runtime applies a due replacement lazily. It expires the old buckets at the mint block,
    // then carries their remaining usage into the replacement window before checking its maximum.
    const effective = replacement ? { ...state, limit: { ...state.limit, max: replacement.max } } : state
    const remaining = mintRateLimitRemaining(effective, block)
    return {
        remainingAllowance: remaining.toString(),
        isMintBlocked: remaining === 0n,
        mintBlockedUntil: mintRateLimitAvailableAt(effective, block)?.toString() ?? null,
        pendingEffectiveBlock: due ? null : (pending?.effectiveBlock.toString() ?? null),
    }
}

type CacheControlInfo = { cacheControl?: { setCacheHint(hint: { maxAge: number }): void } }

@Resolver()
export class MintAvailabilityResolver {
    @Query(() => MintAvailability, { nullable: true })
    async mintAvailability(
        @Arg('collectionId', () => String) collectionId: string,
        @Arg('tokenId', () => String, { nullable: true }) tokenId: string | null,
        @Info() info: CacheControlInfo
    ): Promise<MintAvailability | null> {
        info.cacheControl?.setCacheHint({ maxAge: 0 })
        const snapshot = await readMintAvailabilitySnapshot(
            parseId(collectionId),
            tokenId == null ? undefined : parseId(tokenId)
        )
        if (!snapshot) return null
        return {
            blockNumber: snapshot.block.toString(),
            token: availability(snapshot.token, snapshot.block),
            collection: availability(snapshot.collection, snapshot.block),
        }
    }
}
