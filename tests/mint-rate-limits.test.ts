import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire, Module } from 'node:module'
import test, { after } from 'node:test'
import { Codec, Type, TypeKind } from '@subsquid/scale-codec'
import { Runtime } from '@subsquid/substrate-runtime'
import type { Job } from 'bullmq'
import { Block, EventItem } from '~/contexts'
import { Account, Collection, Token, TokenAccount } from '~/model'
import { normalizeDefaultMintParams, normalizeFlexibleMintParams } from '~/pallet/multi-tokens/calls/mint-rate-limit'
import {
    mintRateLimitChangeScheduled,
    mintRateLimitChangeScheduledEventModel,
    mintRateLimitUpdated,
    mintRateLimitUpdatedEventModel,
} from '~/pallet/multi-tokens/events/mint-rate-limit'
import { toMintRateLimitStateModel } from '~/pallet/multi-tokens/processors/mint-rate-limit-state'
import { decodeCollectionStorageValue, getMixedCollection } from '~/pallet/multi-tokens/storage/collection-values'
import { normalizeMintRateLimitState } from '~/pallet/multi-tokens/storage/mint-rate-limit'
import { decodeTokenStorageValue } from '~/pallet/multi-tokens/storage/token-values'
import { MintAvailabilityResolver } from '~/server-extension/mint-availability'
import { calls, events, storage } from '~/type'
import config from '~/util/config'
import Rpc from '~/util/rpc'
import { Sns, type SnsEvent } from '~/util/sns'
import { applyPendingMintRateLimitChanges } from '~/worker/jobs/tokens/apply-pending-mint-rate-limit-changes'

const testRequire = createRequire(__filename)
const queueModulePath = testRequire.resolve('~/queue')
const originalQueueModule = testRequire.cache[queueModulePath]
assert.equal(originalQueueModule, undefined, 'queue module loaded before the test stub was installed')
const queueModule = new Module(queueModulePath)
queueModule.loaded = true
const appliedPayloads = new Map<string, string>()
const observedPayloads = new Map<string, string>()
const payloadsFor = (key: string) => (key.endsWith(':observed') ? observedPayloads : appliedPayloads)
queueModule.exports = {
    TokensQueue: {
        toKey: (key: string) => key,
        client: Promise.resolve({
            hset: (_key: string, payloads: Record<string, string>) => {
                assert(_key.startsWith('mint-rate-limit-applied:'))
                for (const [id, payload] of Object.entries(payloads)) payloadsFor(_key).set(id, payload)
                return Promise.resolve(Object.keys(payloads).length)
            },
            hgetall: (key: string) => Promise.resolve(Object.fromEntries(payloadsFor(key))),
            hdel: (_key: string, eventId: string) => {
                assert(_key.startsWith('mint-rate-limit-applied:'))
                payloadsFor(_key).delete(eventId)
                return Promise.resolve(1)
            },
        }),
    },
    QueueUtils: {
        dispatchComputeMetadata: () => Promise.resolve(),
        dispatchComputeAccountStats: () => Promise.resolve(),
        dispatchComputeStats: () => Promise.resolve(),
        dispatchComputeTokenNativeMetadata: () => Promise.resolve(),
    },
}
testRequire.cache[queueModulePath] = queueModule

const {
    mintRateLimitUpdated: processMintRateLimitUpdated,
    mintRateLimitChangeScheduled: processMintRateLimitChangeScheduled,
    mintRateLimitChangeCancelled: processMintRateLimitChangeCancelled,
} = testRequire(
    '~/pallet/multi-tokens/processors/mint-rate-limit'
) as typeof import('~/pallet/multi-tokens/processors/mint-rate-limit')
const { minted: processMinted, refreshMintRateLimits } = testRequire(
    '~/pallet/multi-tokens/processors/minted'
) as typeof import('~/pallet/multi-tokens/processors/minted')

after(() => {
    testRequire.cache[queueModulePath] = originalQueueModule
})

type MetadataLine = {
    specName: string
    specVersion: number
    metadata: string
}

function runtimeFor(
    network: 'canary-matrixchain' | 'canary-relaychain',
    version: number,
    call?: (method: string, params?: unknown[]) => Promise<unknown>
): Runtime {
    const metadata = fs
        .readFileSync(`typegen/${network}.jsonl`, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as MetadataLine)
        .find((line) => line.specVersion === version)

    assert(metadata)
    return new Runtime(
        { specName: metadata.specName, specVersion: metadata.specVersion, implName: '', implVersion: 0 },
        metadata.metadata,
        undefined,
        call ? { call } : undefined
    )
}

function runtime1040(call?: (method: string, params?: unknown[]) => Promise<unknown>): Runtime {
    return runtimeFor('canary-matrixchain', 1040, call)
}

const owner = `0x${'11'.repeat(32)}`
const largeMaximum = 9_007_199_254_740_993n

void test('the mint rate limit job waits for an indexed finalized block', async (t) => {
    const query = t.mock.fn(<T>(sql: string): Promise<T> => {
        assert.match(sql, /squid_processor\.status/)
        return Promise.resolve([{ height: -1 }] as T)
    })
    const transaction = t.mock.fn(() => {
        throw new Error('unexpected transaction before finality')
    })
    await applyPendingMintRateLimitChanges({} as Job, { query, transaction })
    assert.equal(query.mock.callCount(), 1)
})

void test('the mint rate limit job applies due replacements and removals in both scopes', async (t) => {
    const state = {
        limit: { period: '80', max: '100' },
        window: { lastSlot: '19', buckets: ['0', '70', '30', '0', '0', '0', '0', '0', '0'] },
    }
    const replacement = { ...state, pending: { effectiveBlock: '200', newLimit: { period: '160', max: '200' } } }
    const removal = { ...state, pending: { effectiveBlock: '200' } }
    const batches = [
        Array.from({ length: 1000 }, (_, index) => ({ id: `1-${index}`, state: replacement })),
        [],
        [{ id: '2', state: removal }],
    ]
    const query = t.mock.fn(<T>(sql: string, parameters?: unknown[]): Promise<T> => {
        if (!parameters) {
            assert.match(sql, /squid_processor\.status/)
            return Promise.resolve([{ height: 200 }] as T)
        }
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
            assert.deepEqual(parameters, [200, 1000])
            return Promise.resolve(batches.shift() as T)
        }
        return Promise.resolve([] as T)
    })
    const transaction = <T>(run: (manager: { query: typeof query }) => Promise<T>): Promise<T> => run({ query })
    const job = { log: () => Promise.resolve(1) } as Job

    await applyPendingMintRateLimitChanges(job, { query, transaction })

    assert.equal(batches.length, 0)
    const updates = query.mock.calls.filter(({ arguments: [sql] }) => sql.startsWith('UPDATE'))
    assert.equal(updates.length, 2)
    assert.match(updates[0].arguments[0], /UPDATE "token"/)
    assert.match(updates[1].arguments[0], /UPDATE "collection"/)
    const tokens = JSON.parse(String(updates[0].arguments[1]?.[0]))
    assert.equal(tokens.length, 1000)
    assert.deepEqual(tokens[0], {
        id: '1-0',
        state: {
            limit: { period: '160', max: '200' },
            window: { lastSlot: '10', buckets: ['0', '70', '0', '0', '0', '0', '0', '0', '0'] },
        },
    })
    assert.deepEqual(JSON.parse(String(updates[1].arguments[1]?.[0])), [{ id: '2', state: null }])
})

void test('the Tokens job sends effective-block SNS and retries it with a stable id', async (t) => {
    const originalTopic = config.amazonSns.topicArn
    config.amazonSns.topicArn = 'test-topic'
    t.after(() => {
        config.amazonSns.topicArn = originalTopic
    })
    let height = 199
    let pending = true
    let failOnce = true
    const query = <T>(sql: string, parameters?: unknown[]): Promise<T> => {
        if (sql.includes('squid_processor.status')) return Promise.resolve([{ height }] as T)
        if (
            sql.includes('{pending,effectiveBlock}') &&
            sql.includes('FOR UPDATE SKIP LOCKED') &&
            sql.includes('FROM "collection"') &&
            pending &&
            height >= 200
        ) {
            const state = {
                limit: { max: '1', period: '144' },
                window: { lastSlot: '11', buckets: ['0', '0', '1', '0', '0', '0', '0', '0', '0'] },
                pending: { effectiveBlock: '200' },
            }
            return Promise.resolve([{ id: '124745', state }] as T)
        }
        if (sql.startsWith('UPDATE')) {
            assert.deepEqual(JSON.parse(String(parameters?.[0])), [{ id: '124745', state: null }])
            pending = false
        }
        if (sql.includes('AS pending')) return Promise.resolve([{ pending: pending ? '200' : null }] as T)
        return Promise.resolve([] as T)
    }
    const transaction = <T>(run: (manager: { query: typeof query }) => Promise<T>): Promise<T> => run({ query })
    const send = t.mock.fn((event: SnsEvent, block: bigint) => {
        assert.equal(pending, false)
        assert.equal(block, 200n)
        assert.equal(event.name, 'MultiTokens.MintRateLimitChangeApplied')
        if (failOnce) {
            failOnce = false
            return Promise.reject(new Error('SNS unavailable'))
        }
        return Promise.resolve(true)
    })
    t.mock.method(Sns, 'getInstance', () => ({ sendFinalized: send }))
    const job = { log: () => Promise.resolve(1) } as Job

    await applyPendingMintRateLimitChanges(job, { query, transaction })
    assert.equal(send.mock.callCount(), 0)
    assert.equal(appliedPayloads.size, 0)

    height = 203
    await assert.rejects(applyPendingMintRateLimitChanges(job, { query, transaction }), /SNS unavailable/)
    assert.equal(appliedPayloads.size, 1)
    await applyPendingMintRateLimitChanges(job, { query, transaction })
    await applyPendingMintRateLimitChanges(job, { query, transaction })
    assert.equal(send.mock.callCount(), 2)
    const [first, retry] = send.mock.calls.map(({ arguments: [event] }) => event)
    assert.equal(first.id, retry.id)
    assert.deepEqual(first.body, { collectionId: '124745', tokenId: null, effectiveBlock: '200', limit: null })
    assert.equal(appliedPayloads.size, 0)
})

function rateState(pendingRemoval = false) {
    return {
        limit: { period: 64, max: largeMaximum },
        window: { lastSlot: 12, buckets: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, largeMaximum] },
        pending: pendingRemoval ? { newLimit: undefined, effectiveBlock: 200 } : undefined,
    }
}

void test('a due replacement drops expired usage and carries the rest into the new window', () => {
    const state = {
        limit: { period: 80n, max: 100n },
        window: { lastSlot: 19n, buckets: [0n, 70n, 30n, 0n, 0n, 0n, 0n, 0n, 0n] },
        pending: { effectiveBlock: 200n, newLimit: { period: 160n, max: largeMaximum } },
    }

    const before = toMintRateLimitStateModel(state, 199)
    assert(before)
    assert.equal(before.limit.max, 100n)
    assert.equal(before.pending?.effectiveBlock, 200n)

    const applied = toMintRateLimitStateModel(state, 200)
    assert(applied)
    assert.equal(applied.limit.max, largeMaximum)
    assert.equal(applied.limit.period, 160n)
    assert.equal(applied.pending, null)
    assert.equal(applied.window.lastSlot, 10n)
    assert.deepEqual(applied.window.buckets, [0n, 70n, 0n, 0n, 0n, 0n, 0n, 0n, 0n])
})

function tokenValue(mintRateLimit: ReturnType<typeof rateState> | undefined) {
    return {
        supply: 1n,
        cap: { __kind: 'Supply', value: 1n },
        freezeState: undefined,
        requiresDeposit: true,
        creationDeposit: { depositor: undefined, amount: 0n },
        ownerDeposit: 0n,
        totalTokenAccountDeposit: 0n,
        attributeCount: 0,
        accountCount: 1,
        marketBehavior: undefined,
        listingForbidden: false,
        metadata: { decimalCount: 0, name: '0x746f6b656e', symbol: '0x544b4e', foreign: undefined },
        infusion: 0n,
        anyoneCanInfuse: false,
        groups: [],
        ephemeralExpiration: undefined,
        isLendable: false,
        lending: undefined,
        mintRateLimit,
    }
}

function collectionValue(mintRateLimit: ReturnType<typeof rateState> | undefined) {
    return {
        owner,
        policy: {
            mint: { maxTokenCount: undefined, maxTokenSupply: undefined, forceCollapsingSupply: false },
            transfer: { isFrozen: false },
            market: { royalty: undefined },
        },
        tokenCount: 0n,
        attributeCount: 0,
        creationDeposit: { depositor: owner, amount: 0n },
        totalDeposit: 0n,
        explicitRoyaltyCurrencies: [],
        totalInfusion: 0n,
        tokenGroupCount: 0,
        mintRateLimit,
    }
}

function encodeCurrentAndLegacy(
    storageName: 'Tokens' | 'Collections',
    value: Record<string, unknown>,
    runtime = runtime1040()
) {
    const type = runtime.description.storage.MultiTokens.items[storageName].value
    const current = runtime.scaleCodec.encodeToHex(type, value)
    const definition = runtime.description.types[type]
    assert.equal(definition.kind, TypeKind.Composite)

    const trailingFields = storageName === 'Tokens' ? 4 : 1
    const types = runtime.description.types.slice() as Type[]
    types[type] = { ...definition, fields: definition.fields.slice(0, -trailingFields) }
    const legacyValue = { ...value }
    if (storageName === 'Tokens') {
        delete legacyValue.ephemeralExpiration
        delete legacyValue.isLendable
        delete legacyValue.lending
    }
    delete legacyValue.mintRateLimit

    return { runtime, current, legacy: new Codec(types).encodeToHex(type, legacyValue) }
}

void test('mint availability applies the collection limit only to new and zero-supply items', async (t) => {
    const specVersion = 1043
    const metadata = fs
        .readFileSync('typegen/canary-matrixchain.jsonl', 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as MetadataLine)
        .find((line) => line.specVersion === specVersion)
    assert(metadata)
    const blockHash = `0x${'aa'.repeat(32)}`
    const blockNumber = 201
    const version = { specName: metadata.specName, specVersion, implName: '', implVersion: 0 }
    const runtime = new Runtime(version, metadata.metadata)
    const blockedPolicy = {
        limit: { period: 8, max: 10n },
        window: { lastSlot: blockNumber, buckets: [0n, 0n, 0n, 10n, 0n, 0n, 0n, 0n, 0n] },
        pending: undefined,
    }
    const availablePolicy = { ...blockedPolicy, limit: { ...blockedPolicy.limit, max: 12n } }
    const collection = encodeCurrentAndLegacy('Collections', collectionValue(blockedPolicy), runtime)
    const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', 34n)
    const tokenKey = runtime.encodeStorageKey('MultiTokens.Tokens', 34n, 12n)
    const tokenType = runtime.description.storage.MultiTokens.items.Tokens.value
    const encodeToken = (supply: bigint, policy: typeof blockedPolicy) =>
        runtime.scaleCodec.encodeToHex(tokenType, { ...tokenValue(policy), supply, creationBlock: 100 })
    const values = new Map<string, string | null>([
        [collectionKey, collection.current],
        [tokenKey, encodeToken(0n, availablePolicy)],
    ])
    const getMetadata = t.mock.fn((hash: string) => {
        assert.equal(hash, blockHash)
        return Promise.resolve(metadata.metadata)
    })
    const getRuntimeVersion = (hash: string) => {
        assert.equal(hash, blockHash)
        return Promise.resolve(version)
    }
    const queryStorage = t.mock.fn((keys: string[], hash: string) => {
        assert.equal(hash, blockHash)
        return Promise.resolve([{ block: blockHash, changes: keys.map((key) => [key, values.get(key) ?? null]) }])
    })
    t.mock.method(Rpc, 'getInstance', () =>
        Promise.resolve({
            api: {
                rpc: {
                    chain: {
                        getHeader: () =>
                            Promise.resolve({
                                hash: { toHex: () => blockHash },
                                number: { toBigInt: () => BigInt(blockNumber) },
                            }),
                    },
                    state: {
                        getRuntimeVersion: { raw: getRuntimeVersion },
                        getMetadata: { raw: getMetadata },
                        queryStorageAt: { raw: queryStorage },
                    },
                },
            },
        })
    )

    const resolver = new MintAvailabilityResolver()
    const newItem = await resolver.mintAvailability('34', null, {})
    assert.equal(newItem?.blockNumber, String(blockNumber))
    assert.equal(newItem.collection?.isMintBlocked, true)
    assert.equal(newItem.token, null)
    assert.deepEqual(queryStorage.mock.calls[0].arguments[0], [collectionKey])

    const zeroItem = await resolver.mintAvailability('34', '12', {})
    assert.equal(zeroItem?.collection?.isMintBlocked, true)
    assert.equal(zeroItem.token?.remainingAllowance, '2')
    assert.deepEqual(queryStorage.mock.calls[1].arguments[0], [collectionKey, tokenKey])

    values.set(tokenKey, encodeToken(1n, availablePolicy))
    const positiveItem = await resolver.mintAvailability('34', '12', {})
    assert.equal(positiveItem?.collection, null)
    assert.equal(positiveItem.token?.isMintBlocked, false)
    assert.equal(positiveItem.token.remainingAllowance, '2')

    values.set(tokenKey, encodeToken(1n, blockedPolicy))
    const blockedItem = await resolver.mintAvailability('34', '12', {})
    assert.equal(blockedItem?.collection, null)
    assert.equal(blockedItem.token?.isMintBlocked, true)

    values.set(tokenKey, encodeCurrentAndLegacy('Tokens', { ...tokenValue(undefined), supply: 0n }).legacy)
    values.set(collectionKey, collection.legacy)
    const legacyItem = await resolver.mintAvailability('34', '12', {})
    assert.equal(legacyItem?.collection, null)
    assert.equal(legacyItem.token, null)
    assert.equal(getMetadata.mock.callCount(), 1)

    values.set(tokenKey, null)
    assert.equal(await resolver.mintAvailability('34', '12', {}), null)
})

void test('Canary Relaychain 1080 decodes current and pre-v6 token and collection storage', () => {
    const runtime = runtimeFor('canary-relaychain', 1080)
    const token = encodeCurrentAndLegacy('Tokens', tokenValue(rateState(true)), runtime)
    const collection = encodeCurrentAndLegacy('Collections', collectionValue(rateState()), runtime)

    assert.equal(decodeTokenStorageValue(runtime, token.current).mintRateLimit?.limit.max, largeMaximum)
    assert.equal(decodeTokenStorageValue(runtime, token.legacy).mintRateLimit, undefined)
    assert.equal(decodeCollectionStorageValue(runtime, collection.current).mintRateLimit?.limit.max, largeMaximum)
    assert.equal(decodeCollectionStorageValue(runtime, collection.legacy).mintRateLimit, undefined)
})

void test('Canary Relaychain 1080 metadata matches the indexed event, call, and storage codecs', () => {
    const block = { _runtime: runtimeFor('canary-relaychain', 1080) } as Block

    assert(events.marketplace.listingCreated.v1080.matches(block))
    assert(events.multiTokens.tokenMutated.v1080.matches(block))
    assert(events.multiTokens.frozen.v1080.matches(block))
    assert(calls.fuelTanks.createFuelTank.v1080.matches(block))
    assert(calls.fuelTanks.insertRuleSet.v1080.matches(block))
    assert(calls.fuelTanks.dispatch.v1080.matches(block))
    assert(calls.multiTokens.mint.v1080.matches(block))
    assert(calls.utility.batchAll.v1080.matches(block))
    assert(storage.multiTokens.collections.v1080.is(block))
    assert(storage.multiTokens.tokens.v1080.is(block))
    assert(storage.multiTokens.attributes.v1080.is(block))
    assert(storage.multiTokens.tokenGroupAttributes.v1080.is(block))
})

function eventItem(runtime: Runtime, name: string, args: unknown): EventItem {
    return { id: '190-2', name, args, block: { _runtime: runtime } } as EventItem
}

void test('v1040 metadata exposes mint rate limit storage, calls, and lifecycle events', () => {
    const runtime = runtime1040()
    assert(runtime.description.storage.MultiTokens.items.Tokens)
    assert(runtime.description.storage.MultiTokens.items.Collections)

    const variantNames = (rootType: number) => {
        const root = runtime.description.types[rootType]
        assert.equal(root.kind, TypeKind.Variant)
        const pallet = root.variants.find((variant) => variant.name === 'MultiTokens')
        assert(pallet?.fields[0])
        const nested = runtime.description.types[pallet.fields[0].type]
        assert.equal(nested.kind, TypeKind.Variant)
        return new Set(nested.variants.map((variant) => variant.name))
    }
    const events = variantNames(runtime.description.event)
    const calls = variantNames(runtime.description.call)
    for (const name of ['MintRateLimitUpdated', 'MintRateLimitChangeScheduled', 'MintRateLimitChangeCancelled']) {
        assert(events.has(name))
    }
    for (const name of ['set_mint_rate_limit', 'cancel_mint_rate_limit_change', 'force_set_mint_rate_limit']) {
        assert(calls.has(name))
    }
})

void test('current and strict legacy token layouts decode without losing large values', () => {
    const { runtime, current, legacy } = encodeCurrentAndLegacy('Tokens', tokenValue(rateState(true)))
    const decoded = decodeTokenStorageValue(runtime, current)
    const old = decodeTokenStorageValue(runtime, legacy)

    assert(decoded.mintRateLimit)
    assert(decoded.mintRateLimit.pending)
    assert.equal(decoded.mintRateLimit.limit.max, largeMaximum)
    assert.equal(decoded.mintRateLimit.window.buckets.length, 9)
    assert.equal(decoded.mintRateLimit.window.buckets[8], largeMaximum)
    assert.equal(decoded.mintRateLimit.pending.newLimit, undefined)
    assert.equal(decoded.mintRateLimit.pending.effectiveBlock, 200n)
    assert.equal(old.mintRateLimit, undefined)
    assert.throws(() => decodeTokenStorageValue(runtime, `${current}ff`), /current or strict pre-v6 token/)
})

void test('current and strict legacy collection layouts decode and collection zero is queried', async () => {
    const encoded = encodeCurrentAndLegacy('Collections', collectionValue(rateState()))
    assert.equal(decodeCollectionStorageValue(encoded.runtime, encoded.current).mintRateLimit?.limit.max, largeMaximum)
    assert.equal(decodeCollectionStorageValue(encoded.runtime, encoded.legacy).mintRateLimit, undefined)
    assert.throws(
        () => decodeCollectionStorageValue(encoded.runtime, `${encoded.current}ff`),
        /current or strict pre-v6 collection/
    )

    const runtime = runtime1040((method, params) => {
        assert.equal(method, 'state_getStorageAt')
        assert(params)
        assert.equal(params[0], runtime.encodeStorageKey('MultiTokens.Collections', 0n))
        assert.equal(params[1], '0xabc')
        return Promise.resolve(encoded.current)
    })
    const collection = await getMixedCollection({ _runtime: runtime, hash: '0xabc' } as Block, 0n)
    assert.equal(collection?.tokenCount, 0n)
})

void test('normalization rejects unsafe numbers and malformed windows', () => {
    assert.throws(
        () => normalizeMintRateLimitState({ ...rateState(), limit: { period: 1, max: Number.MAX_SAFE_INTEGER + 1 } }),
        /lossless integer/
    )
    assert.throws(
        () => normalizeMintRateLimitState({ ...rateState(), window: { lastSlot: 1, buckets: [1n] } }),
        /9 buckets/
    )
})

void test('current mint parameter normalizers retain create policies across direct, batch, and force shapes', () => {
    const create = {
        __kind: 'CreateToken' as const,
        mintRateLimit: { period: 64, max: largeMaximum },
    }
    const direct = normalizeDefaultMintParams(create)
    const force = normalizeFlexibleMintParams({ __kind: 'CreateOrMint', value: create })

    assert.equal(direct.__kind === 'CreateToken' && direct.mintRateLimit?.max, largeMaximum)
    assert.equal(force.__kind === 'CreateOrMint' && force.value.mintRateLimit?.period, 64n)
})

void test('lifecycle event models preserve scope, large limits, scheduled removal, and nullable extrinsics', () => {
    const runtime = runtime1040()
    const updatedItem = eventItem(runtime, 'MultiTokens.MintRateLimitUpdated', {
        collectionId: '0',
        tokenId: '0',
        limit: { period: 64, max: largeMaximum.toString() },
    })
    const scheduledItem = eventItem(runtime, 'MultiTokens.MintRateLimitChangeScheduled', {
        collectionId: '0',
        tokenId: undefined,
        newLimit: undefined,
        effectiveBlock: 200,
    })
    const updated = mintRateLimitUpdated(updatedItem)
    const scheduled = mintRateLimitChangeScheduled(scheduledItem)
    const updatedModel = mintRateLimitUpdatedEventModel(updatedItem, updated)
    const scheduledModel = mintRateLimitChangeScheduledEventModel(scheduledItem, scheduled)

    assert.equal(updated.limit?.max, largeMaximum)
    assert.equal(updatedModel.collectionId, '0')
    assert.equal(updatedModel.tokenId, '0-0')
    assert.equal(updatedModel.extrinsic, null)
    assert.equal(scheduled.newLimit, undefined)
    assert.equal(scheduledModel.data.newLimit, undefined)
    assert.equal(scheduledModel.data.effectiveBlock, 200n)
})

void test('live mint rate limit processors persist pinned state and return SNS with SNS configured', async (t) => {
    const collectionBytes = encodeCurrentAndLegacy('Collections', collectionValue(rateState())).current
    const tokenBytes = encodeCurrentAndLegacy('Tokens', tokenValue(rateState(true))).current
    let storageQueries = 0
    const runtime = runtime1040((method, params) => {
        assert.equal(method, 'state_getStorageAt')
        assert(params)
        assert.equal(params[1], '0xblock')
        storageQueries++
        const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', 0n)
        const tokenKey = runtime.encodeStorageKey('MultiTokens.Tokens', 0n, 0n)
        if (params[0] === collectionKey) return Promise.resolve(collectionBytes)
        if (params[0] === tokenKey) return Promise.resolve(tokenBytes)
        return Promise.resolve(null)
    })
    const collection = new Collection({ id: '0' })
    const token = new Token({ id: '0-0', tokenId: 0n, collection })
    const saved: unknown[] = []
    const ctx = {
        log: { warn: () => undefined },
        store: {
            findOneBy: (entity: unknown) => Promise.resolve(entity === Collection ? collection : token),
            save: (entity: unknown) => Promise.resolve(saved.push(entity)),
        },
    } as never
    const collectionEvent = eventItem(runtime, 'MultiTokens.MintRateLimitUpdated', {
        collectionId: '0',
        tokenId: undefined,
        limit: { period: 64, max: '100' },
    })
    const tokenEvent = eventItem(runtime, 'MultiTokens.MintRateLimitUpdated', {
        collectionId: '0',
        tokenId: '0',
        limit: { period: 64, max: '100' },
    })
    const scheduledEvent = eventItem(runtime, 'MultiTokens.MintRateLimitChangeScheduled', {
        collectionId: '0',
        tokenId: undefined,
        newLimit: undefined,
        effectiveBlock: 200,
    })
    const cancelledEvent = eventItem(runtime, 'MultiTokens.MintRateLimitChangeCancelled', {
        collectionId: '0',
        tokenId: '0',
    })

    const block = { _runtime: runtime, height: 190, hash: '0xblock' }
    const originalTopic = config.amazonSns.topicArn
    config.amazonSns.topicArn = 'test-topic'
    t.after(() => {
        config.amazonSns.topicArn = originalTopic
    })

    for (const [handler, item] of [
        [processMintRateLimitUpdated, collectionEvent],
        [processMintRateLimitUpdated, tokenEvent],
        [processMintRateLimitChangeScheduled, scheduledEvent],
        [processMintRateLimitChangeCancelled, cancelledEvent],
    ] as const) {
        const result = await handler(ctx, block, item, false)
        assert(Array.isArray(result))
        const message = result[1]
        assert(message && 'body' in message)
        assert.equal(message.id, item.id)
        assert.equal(message.name, item.name)
        if (item === scheduledEvent) assert.equal(message.body.effectiveBlock, 200n)
    }

    assert.equal(storageQueries, 4)
    assert.equal(saved.length, 4)
    assert.equal(collection.mintRateLimit?.limit.max, largeMaximum)
    assert.equal(token.mintRateLimit?.pending?.effectiveBlock, 200n)
})

void test('mint rate limit refresh distinguishes deleted indexed entities from missing pinned storage', async () => {
    const runtime = runtime1040((method, params) => {
        assert.equal(method, 'state_getStorageAt')
        assert.equal(params?.[1], '0xmissing')
        return Promise.resolve(null)
    })
    const event = eventItem(runtime, 'MultiTokens.MintRateLimitUpdated', {
        collectionId: '0',
        tokenId: undefined,
        limit: { period: 64, max: '100' },
    })
    const warnings: string[] = []
    const block = { _runtime: runtime, height: 190, hash: '0xmissing' }
    const missingEntityCtx = {
        log: { warn: (message: string) => warnings.push(message) },
        store: {
            findOneBy: () => Promise.resolve(undefined),
            save: () => Promise.reject(new Error('unexpected save')),
        },
    } as never

    await processMintRateLimitUpdated(missingEntityCtx, block, event, false)
    assert.deepEqual(warnings, ['[MintRateLimit] Indexed collection 0 was absent'])

    const staleCollection = new Collection({ id: '0', mintRateLimit: null })
    const missingStorageCtx = {
        log: { warn: () => undefined },
        store: {
            findOneBy: () => Promise.resolve(staleCollection),
            save: () => Promise.reject(new Error('unexpected save')),
        },
    } as never

    await assert.rejects(
        processMintRateLimitUpdated(missingStorageCtx, block, event, false),
        /Collection 0 storage was absent at block 190/
    )
})

void test('mint refreshes both token and collection rate limit windows from pinned storage', async () => {
    const collectionBytes = encodeCurrentAndLegacy('Collections', collectionValue(rateState())).current
    const tokenBytes = encodeCurrentAndLegacy('Tokens', tokenValue(rateState(true))).current
    let storageQueries = 0
    const runtime = runtime1040((method, params) => {
        assert.equal(method, 'state_getStorageAt')
        assert(params)
        assert.equal(params[1], '0xmint')
        storageQueries++

        const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', 0n)
        const tokenKey = runtime.encodeStorageKey('MultiTokens.Tokens', 0n, 0n)
        if (params[0] === collectionKey) return Promise.resolve(collectionBytes)
        if (params[0] === tokenKey) return Promise.resolve(tokenBytes)
        return Promise.resolve(null)
    })
    const collection = new Collection({ id: '0', collectionId: 0n, mintRateLimit: null })
    const token = new Token({ id: '0-0', tokenId: 0n, collection, mintRateLimit: null })
    const warnings: string[] = []
    const ctx = { log: { warn: (message: string) => warnings.push(message) } } as never

    const collectionUpdated = await refreshMintRateLimits(
        ctx,
        { _runtime: runtime, height: 199, hash: '0xmint' } as Block,
        token,
        0n,
        0n
    )

    assert.equal(collectionUpdated, true)
    assert.equal(storageQueries, 2)
    assert.deepEqual(warnings, [])
    assert.equal(token.mintRateLimit?.pending?.effectiveBlock, 200n)
    assert.equal(collection.mintRateLimit?.limit.max, largeMaximum)

    await refreshMintRateLimits(ctx, { _runtime: runtime, height: 200, hash: '0xmint' } as Block, token, 0n, 0n)
    assert.equal(token.mintRateLimit, null)
})

void test('Minted returns one SNS body with null or the observed mint rate status', async () => {
    const collectionBytes = encodeCurrentAndLegacy('Collections', collectionValue(undefined)).current
    let tokenBytes = encodeCurrentAndLegacy('Tokens', tokenValue(undefined)).current
    const runtime = runtime1040((_method, params) => {
        const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', 2n)
        const tokenKey = runtime.encodeStorageKey('MultiTokens.Tokens', 2n, 0n)
        return Promise.resolve(
            params?.[0] === collectionKey ? collectionBytes : params?.[0] === tokenKey ? tokenBytes : null
        )
    })
    const collection = new Collection({ id: '2', collectionId: 2n })
    const token = new Token({ id: '2-0', tokenId: 0n, collection, supply: 0n, infusion: 0n })
    const account = new Account({ id: owner })
    const tokenAccount = new TokenAccount({ balance: 0n, totalBalance: 0n })
    const ctx = {
        store: {
            findOneBy: () => Promise.resolve(account),
            findOne: (entity: unknown) => Promise.resolve(entity === Token ? token : tokenAccount),
            save: () => Promise.resolve(),
        },
    } as never
    const item = eventItem(runtime, 'MultiTokens.Minted', {
        collectionId: '2',
        tokenId: '0',
        issuer: { __kind: 'Signed', value: owner },
        recipient: owner,
        amount: '1',
    })
    const block = { _runtime: runtime, height: 100, hash: '0xmint' } as Block
    const ordinary = await processMinted(ctx, block, item, false)
    assert(Array.isArray(ordinary))
    const ordinarySns = ordinary[2]
    assert(ordinarySns)
    assert.equal(ordinarySns.name, item.name)
    assert.equal(ordinarySns.body.mintRateLimitStatus, null)

    tokenBytes = encodeCurrentAndLegacy('Tokens', tokenValue(rateState())).current
    const limited = await processMinted(ctx, block, item, false)
    assert(Array.isArray(limited))
    const limitedSns = limited[2]
    assert(limitedSns)
    assert.equal(limitedSns.id, item.id)
    assert.equal(limitedSns.name, item.name)
    assert.deepEqual(limitedSns.body.mintRateLimitStatus, [
        {
            scope: 'token',
            status: 'reached',
            effectiveBlock: '100',
            limit: { max: largeMaximum.toString(), period: '64' },
        },
    ])
})

void test('the existing Tokens job publishes and retries quiet reopenings at finalized height', async (t) => {
    const originalTopic = config.amazonSns.topicArn
    config.amazonSns.topicArn = 'test-topic'
    t.after(() => {
        config.amazonSns.topicArn = originalTopic
    })
    let height = 199
    let waiting = true
    let failOnce = true
    const quietToken = {
        id: '124650-3',
        state: {
            limit: { max: '1', period: '8' },
            window: { lastSlot: '191', buckets: ['0', '0', '1', '0', '0', '0', '0', '0', '0'] },
            mintBlockedUntil: '200',
        },
    }
    const query = <T>(sql: string, params?: unknown[]): Promise<T> => {
        if (sql.includes('squid_processor.status')) return Promise.resolve([{ height }] as T)
        if (sql.includes('mintBlockedUntil') && sql.startsWith('SELECT') && sql.includes('FROM "token"')) {
            assert.equal(params?.[0], height)
            return Promise.resolve((waiting && height >= 200 ? [quietToken] : []) as T)
        }
        if (sql.startsWith('UPDATE "token"') && sql.includes("- 'mintBlockedUntil'")) {
            assert.deepEqual(params, [['124650-3']])
            waiting = false
        }
        return Promise.resolve([] as T)
    }
    const transaction = <T>(run: (manager: { query: typeof query }) => Promise<T>) => run({ query })
    const send = t.mock.fn((event: SnsEvent, block: bigint) => {
        assert.equal(event.name, 'MultiTokens.MintRateLimitAvailable')
        assert.equal(block, 200n)
        if (failOnce) {
            failOnce = false
            return Promise.reject(new Error('temporary SNS failure'))
        }
        return Promise.resolve(true)
    })
    t.mock.method(Sns, 'getInstance', () => ({ sendFinalized: send }))
    const job = { log: () => Promise.resolve(1) } as Job

    await applyPendingMintRateLimitChanges(job, { query, transaction })
    assert.equal(send.mock.callCount(), 0)
    height = 202
    await assert.rejects(applyPendingMintRateLimitChanges(job, { query, transaction }), /temporary SNS failure/)
    assert.equal(waiting, true)
    await applyPendingMintRateLimitChanges(job, { query, transaction })
    await applyPendingMintRateLimitChanges(job, { query, transaction })
    const [first, retry] = send.mock.calls.map(({ arguments: [event] }) => event)
    assert.equal(send.mock.callCount(), 2)
    assert.equal(first.id, retry.id)
    assert.equal(waiting, false)
})

void test('a scheduled removal publishes once whether the mint or worker settles it first', async (t) => {
    const originalTopic = config.amazonSns.topicArn
    config.amazonSns.topicArn = 'fixture-only'
    t.after(() => {
        config.amazonSns.topicArn = originalTopic
    })

    const appliedMessages: SnsEvent[] = []
    let rejectSend = false
    t.mock.method(Sns, 'getInstance', () => ({
        sendFinalized: (event: SnsEvent) => {
            if (rejectSend) return Promise.reject(new Error('SNS unavailable'))
            appliedMessages.push(event)
            return Promise.resolve(true)
        },
    }))
    let canonicalHash = '0xobserved'
    const getBlockHash = t.mock.fn((height: number) => {
        assert.equal(height, 201)
        return Promise.resolve(canonicalHash)
    })
    t.mock.method(Rpc, 'getInstance', () =>
        Promise.resolve({
            api: { rpc: { chain: { getBlockHash: { raw: getBlockHash } } } },
        })
    )
    const collectionBytes = encodeCurrentAndLegacy('Collections', collectionValue(undefined)).current
    const tokenBytes = encodeCurrentAndLegacy('Tokens', tokenValue(undefined)).current
    const runtime = runtime1040((_method, params) => {
        const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', 2n)
        const tokenKey = runtime.encodeStorageKey('MultiTokens.Tokens', 2n, 0n)
        return Promise.resolve(
            params?.[0] === collectionKey ? collectionBytes : params?.[0] === tokenKey ? tokenBytes : null
        )
    })
    const pendingPolicy = toMintRateLimitStateModel(
        {
            limit: { period: 64n, max: 100n },
            window: { lastSlot: 24n, buckets: Array<bigint>(9).fill(0n) },
            pending: { effectiveBlock: 200n, newLimit: undefined },
        },
        199
    )
    assert.equal(pendingPolicy?.pending?.effectiveBlock, 200n)
    const block = { _runtime: runtime, height: 201, hash: '0xobserved' } as Block
    const event = eventItem(runtime, 'MultiTokens.Minted', {
        collectionId: '2',
        tokenId: '0',
        issuer: { __kind: 'Signed', value: owner },
        recipient: owner,
        amount: '1',
    })
    const account = new Account({ id: owner })
    const job = { log: () => Promise.resolve(1) } as Job

    for (const scenario of ['mint first', 'worker first', 'aborted mint', 'orphaned observation'] as const) {
        let finalizedHeight = 200
        let indexedPolicy = pendingPolicy
        const mint = async (skipSave = false) => {
            const collection = new Collection({ id: '2', collectionId: 2n })
            const token = new Token({
                id: '2-0',
                tokenId: 0n,
                collection,
                supply: 0n,
                infusion: 0n,
                mintRateLimit: pendingPolicy,
            })
            const tokenAccount = new TokenAccount({ balance: 0n, totalBalance: 0n })
            const ctx = {
                store: {
                    findOneBy: () => Promise.resolve(account),
                    findOne: (entity: unknown, options: { lock?: { mode: string } }) => {
                        if (options.lock) {
                            assert.equal(options.lock.mode, 'pessimistic_write')
                            return Promise.resolve(new Token({ id: token.id, mintRateLimit: indexedPolicy }))
                        }
                        return Promise.resolve(entity === Token ? token : tokenAccount)
                    },
                    save: (entity: unknown) => {
                        if (entity instanceof Token) indexedPolicy = entity.mintRateLimit ?? null
                        return Promise.resolve()
                    },
                },
            } as never
            const result = await processMinted(ctx, block, event, skipSave)
            assert(Array.isArray(result))
            if (skipSave) {
                assert.equal(result[2], undefined)
                return
            }
            assert.equal(result[2]?.name, 'MultiTokens.Minted')
            assert.equal(result[2].body.mintRateLimitStatus, null)
        }
        const query = <T>(sql: string, params?: unknown[]): Promise<T> => {
            if (sql.includes('squid_processor.status')) return Promise.resolve([{ height: finalizedHeight }] as T)
            if (sql.includes('pending,effectiveBlock') && sql.includes('FOR UPDATE') && sql.includes('FROM "token"')) {
                const state = indexedPolicy
                return Promise.resolve((state?.pending ? [{ id: '2-0', state: state.toJSON() }] : []) as T)
            }
            if (sql.startsWith('UPDATE "token"')) {
                assert.deepEqual(JSON.parse(String(params?.[0])), [{ id: '2-0', state: null }])
                indexedPolicy = null
            }
            if (sql.includes('AS pending'))
                return Promise.resolve([{ pending: indexedPolicy?.pending?.effectiveBlock.toString() ?? null }] as T)
            return Promise.resolve([] as T)
        }
        const transaction = <T>(run: (manager: { query: typeof query }) => Promise<T>) => run({ query })
        const worker = () => applyPendingMintRateLimitChanges(job, { query, transaction })
        appliedMessages.length = 0
        const rpcCalls = getBlockHash.mock.callCount()
        await mint(true)
        assert.equal(observedPayloads.size, 0, 'historical replay does not stage a notification')
        if (scenario === 'worker first') {
            await worker()
            await mint()
            assert.equal(observedPayloads.size, 0, 'the worker already consumed the pending policy')
        } else if (scenario === 'aborted mint') {
            await mint()
            assert.equal(observedPayloads.size, 1)
            indexedPolicy = pendingPolicy
            await worker()
            assert.equal(appliedMessages.length, 1)
            assert.equal(observedPayloads.size, 0)
            await mint()
        } else {
            await mint()
            assert.equal(observedPayloads.size, 1)
            await worker()
            assert.equal(getBlockHash.mock.callCount(), rpcCalls, 'the observing block is still hot')
            assert.equal(appliedMessages.length, 0)
        }
        finalizedHeight = 201
        if (scenario === 'mint first') {
            rejectSend = true
            await assert.rejects(worker(), /SNS unavailable/)
            assert.equal(observedPayloads.size, 1)
            rejectSend = false
        }
        if (scenario === 'orphaned observation') canonicalHash = '0xcanonical'
        await worker()
        await worker()
        assert.equal(indexedPolicy, null)
        assert.equal(observedPayloads.size, 0)
        assert.deepEqual(
            appliedMessages.map(({ name, body }) => ({ name, body })),
            scenario === 'orphaned observation'
                ? []
                : [
                      {
                          name: 'MultiTokens.MintRateLimitChangeApplied',
                          body: { collectionId: '2', tokenId: '0', effectiveBlock: '200', limit: null },
                      },
                  ]
        )
    }
})
