import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import type { MintRateLimitState } from '~/pallet/common/types'
import * as chainStorage from '~/pallet/multi-tokens/storage/mint-availability'
import { MintAvailabilityResolver } from '~/server-extension/mint-availability'

const graphqlRequire = createRequire(require.resolve('@subsquid/graphql-server'))
const { graphql } = graphqlRequire('graphql')
const { loadCustomResolvers } = graphqlRequire('./resolvers')
const { Server } = graphqlRequire('./server')
const { ApolloServerPluginCacheControl } = graphqlRequire('@subsquid/apollo-server-core')
const openreaderRequire = createRequire(graphqlRequire.resolve('@subsquid/openreader/lib/server'))
const { ApolloServer } = openreaderRequire('@subsquid/apollo-server-express')

function policy(used: bigint, max = 10n, pending?: MintRateLimitState['pending']): MintRateLimitState {
    return {
        limit: { max, period: 8n },
        window: { lastSlot: 100n, buckets: [0n, used, ...Array<bigint>(7).fill(0n)] },
        pending,
    }
}

void test('mint availability reports the applicable current policies through GraphQL', async (t) => {
    const server = new Server({ dir: path.resolve(__dirname, '..'), squidStatus: false })
    server.customResolvers = () => loadCustomResolvers(MintAvailabilityResolver)
    const schema = await server.schema()

    await t.test('the GraphQL response overrides the server cache lifetime for confirmation reads', async (t) => {
        let maxAge: number | undefined
        const apollo = new ApolloServer({
            schema,
            plugins: [
                ApolloServerPluginCacheControl({ defaultMaxAge: 3 }),
                {
                    requestDidStart: () => ({
                        willSendResponse: ({ overallCachePolicy }: { overallCachePolicy: { maxAge: number } }) => {
                            maxAge = overallCachePolicy.maxAge
                        },
                    }),
                },
            ],
        })
        t.after(() => apollo.stop())
        t.mock.method(chainStorage, 'readMintAvailabilitySnapshot', () => Promise.resolve({ block: 100n }))
        const result = await apollo.executeOperation({
            query: '{ mintAvailability(collectionId: "34") { blockNumber } }',
        })
        assert.equal(result.errors, undefined)
        assert.equal(maxAge, 0)
    })

    async function availability(snapshot: chainStorage.MintAvailabilitySnapshot | null, tokenId: string | null = '12') {
        const read = t.mock.method(
            chainStorage,
            'readMintAvailabilitySnapshot',
            (collection: bigint, token?: bigint) => {
                assert.equal(collection, 34n)
                assert.equal(token, tokenId == null ? undefined : BigInt(tokenId))
                return Promise.resolve(snapshot)
            }
        )
        try {
            const result = await graphql({
                schema,
                source: `query ($tokenId: String) {
                mintAvailability(collectionId: "34", tokenId: $tokenId) {
                    blockNumber
                    token { isMintBlocked remainingAllowance mintBlockedUntil pendingEffectiveBlock }
                    collection { isMintBlocked remainingAllowance mintBlockedUntil pendingEffectiveBlock }
                }
            }`,
                variableValues: { tokenId },
                contextValue: {},
            })
            assert.equal(result.errors, undefined)
            return result.data.mintAvailability
        } finally {
            read.mock.restore()
        }
    }

    await t.test('unlimited scopes are null and large raw allowances preserve precision', async () => {
        const max = 2n ** 128n - 1n
        const state = await availability({ block: 100n, token: policy(1n, max) })
        assert.equal(state.blockNumber, '100')
        assert.equal(state.token.remainingAllowance, String(max - 1n))
        assert.equal(state.token.isMintBlocked, false)
        assert.equal(state.collection, null)
    })

    await t.test('a new item returns collection capacity and an absent item returns no snapshot', async () => {
        const newItem = await availability({ block: 100n, collection: policy(4n) }, null)
        assert.equal(newItem.token, null)
        assert.equal(newItem.collection.remainingAllowance, '6')

        const missingItem = await availability(null)
        assert.equal(missingItem, null)
        const unlimitedItem = await availability({ block: 100n })
        assert.equal(unlimitedItem.token, null)
        assert.equal(unlimitedItem.collection, null)
    })

    await t.test('a scheduled removal keeps mint blocked until its effective block', async () => {
        const token = policy(10n, 10n, { effectiveBlock: 105n })
        const before = await availability({ block: 104n, token })
        assert.equal(before.token.isMintBlocked, true)
        assert.equal(before.token.remainingAllowance, '0')
        assert.equal(before.token.pendingEffectiveBlock, '105')
        assert.equal(before.token.mintBlockedUntil, '109')

        const effective = await availability({ block: 105n, token })
        assert.equal(effective.token, null)
    })

    await t.test('a replacement carries usage and can stay exhausted after the effective block', async () => {
        const token = policy(10n, 10n, { effectiveBlock: 105n, newLimit: { max: 10n, period: 16n } })
        const before = await availability({ block: 104n, token })
        assert.equal(before.token.pendingEffectiveBlock, '105')
        assert.equal(before.token.mintBlockedUntil, '109')

        const effective = await availability({ block: 105n, token })
        assert.equal(effective.token.isMintBlocked, true)
        assert.equal(effective.token.remainingAllowance, '0')
        assert.equal(effective.token.pendingEffectiveBlock, null)
        assert.equal(effective.token.mintBlockedUntil, '109')

        const reopened = await availability({ block: 109n, token })
        assert.equal(reopened.token.remainingAllowance, '10')
    })

    await t.test(
        'a natural reopen can precede a pending change, and cancellation clears its effective block',
        async () => {
            const token = policy(10n, 10n, { effectiveBlock: 120n })
            const before = await availability({ block: 108n, token })
            assert.equal(before.token.isMintBlocked, true)
            assert.equal(before.token.mintBlockedUntil, '109')
            assert.equal(before.token.pendingEffectiveBlock, '120')

            const reopened = await availability({ block: 109n, token })
            assert.equal(reopened.token.isMintBlocked, false)
            assert.equal(reopened.token.remainingAllowance, '10')
            assert.equal(reopened.token.pendingEffectiveBlock, '120')

            const cancelled = await availability({ block: 104n, token: policy(10n) })
            assert.equal(cancelled.token.isMintBlocked, true)
            assert.equal(cancelled.token.mintBlockedUntil, '109')
            assert.equal(cancelled.token.pendingEffectiveBlock, null)
        }
    )
})
