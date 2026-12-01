import assert from 'node:assert/strict'
import type { ApiPromise } from '@polkadot/api'
import { Runtime } from '@subsquid/substrate-runtime'
import type { MintRateLimitState } from '~/pallet/common/types'
import Rpc from '~/util/rpc'
import { decodeCollectionStorageValue } from './collection-values'
import { decodeTokenStorageValue } from './token-values'

type StorageChanges = { changes: [string, string | null][]; block: string }[]

export type MintAvailabilitySnapshot = {
    block: bigint
    token?: MintRateLimitState
    collection?: MintRateLimitState
}

let cachedRuntime: { key: string; runtime: Promise<Runtime> } | undefined

async function runtimeAt(api: ApiPromise, blockHash: string): Promise<Runtime> {
    const version = await api.rpc.state.getRuntimeVersion.raw<ConstructorParameters<typeof Runtime>[0]>(blockHash)
    const key = `${version.specName}:${version.specVersion}`
    if (cachedRuntime?.key === key) return cachedRuntime.runtime

    const runtime = api.rpc.state.getMetadata
        .raw<string>(blockHash)
        .then((metadata) => new Runtime(version, metadata))
        .catch((error: unknown) => {
            if (cachedRuntime?.runtime === runtime) cachedRuntime = undefined
            throw error
        })
    cachedRuntime = { key, runtime }
    return runtime
}

export async function readMintAvailabilitySnapshot(
    collectionId: bigint,
    tokenId?: bigint
): Promise<MintAvailabilitySnapshot | null> {
    const { api } = await Rpc.getInstance()
    const header = await api.rpc.chain.getHeader()
    const block = header.number.toBigInt()
    const blockHash = header.hash.toHex()
    const runtime = await runtimeAt(api, blockHash)
    if (!Object.prototype.hasOwnProperty.call(runtime.description.storage, 'MultiTokens')) return null

    const collectionKey = runtime.encodeStorageKey('MultiTokens.Collections', collectionId)
    const tokenKey =
        tokenId === undefined ? null : runtime.encodeStorageKey('MultiTokens.Tokens', collectionId, tokenId)
    const keys = tokenKey == null ? [collectionKey] : [collectionKey, tokenKey]
    const result = await api.rpc.state.queryStorageAt.raw<StorageChanges>(keys, blockHash)
    assert(result.length === 1 && result[0].block === blockHash, 'Unexpected mint availability storage block')
    const changes = new Map(result[0].changes)
    assert(
        keys.every((key) => changes.has(key)),
        'Incomplete mint availability storage response'
    )

    const collectionValue = changes.get(collectionKey)
    if (!collectionValue || collectionValue === '0x') return null
    const collection = decodeCollectionStorageValue(runtime, collectionValue)
    if (tokenKey == null) return { block, collection: collection.mintRateLimit }

    const tokenValue = changes.get(tokenKey)
    if (!tokenValue || tokenValue === '0x') return null
    const token = decodeTokenStorageValue(runtime, tokenValue)
    return {
        block,
        token: token.mintRateLimit,
        collection: token.supply === 0n ? collection.mintRateLimit : undefined,
    }
}
