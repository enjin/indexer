import { TransactionViewBuilder } from '../builder'
import { displayValue, getArg } from '../call'
import { UnsafeTransactionViewError } from '~/decoder/view/errors'
import type { ViewBuilderFn } from '../types'

/**
 * The account a teleport credits, from a beneficiary location of one AccountId32 junction
 * (X1 is an object in V2/V3 and a one-item array from V4). Anything else is refused, so the
 * signer never confirms a teleport without seeing who receives it.
 */
function beneficiaryAccount(beneficiary: unknown): string {
    if (beneficiary === undefined) return ''
    if (!beneficiary || typeof beneficiary !== 'object' || Array.isArray(beneficiary)) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport beneficiary')
    }

    const versions = Object.keys(beneficiary)
    const location = versions.length === 1 ? (beneficiary as Record<string, unknown>)[versions[0]] : undefined
    const x1 = getArg({ location }, 'location.interior.X1')
    const junction = Array.isArray(x1) ? (x1.length === 1 ? x1[0] : undefined) : x1
    const id = displayValue(getArg({ junction }, 'junction.AccountId32.id'))

    if (getArg({ location }, 'location.parents') !== 0 || !id) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport beneficiary')
    }

    return id
}

export const buildTeleportView: ViewBuilderFn = ({ call, network, coinId }) => {
    const assets = getArg(call.params, 'assets')
    if (!assets || typeof assets !== 'object' || Array.isArray(assets)) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport amount')
    }
    const versions = Object.keys(assets)
    const version = versions[0]
    if (versions.length !== 1 || !['V2', 'V3', 'V4', 'V5'].includes(version)) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport amount')
    }
    const items = getArg(call.params, `assets.${version}`)
    // This view only renders one ENJ amount; extra assets must not be hidden or mislabeled.
    if (!Array.isArray(items) || items.length !== 1) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport amount')
    }
    const asset = items[0] as Record<string, unknown>
    const amount = getArg(asset, 'fun.Fungible')
    const location = getArg(asset, version === 'V2' || version === 'V3' ? 'id.Concrete' : 'id')
    const parents = getArg({ location }, 'location.parents')
    const interior = getArg({ location }, 'location.interior')
    const isHere =
        interior === 'Here' ||
        (!!interior &&
            typeof interior === 'object' &&
            !Array.isArray(interior) &&
            Object.keys(interior).length === 1 &&
            'Here' in interior &&
            interior.Here === null)
    const nativeParents = network.endsWith('Matrixchain') ? 1 : 0
    if (
        parents !== nativeParents ||
        !isHere ||
        (typeof amount !== 'string' && typeof amount !== 'bigint') ||
        !/^\d+$/.test(amount.toString())
    ) {
        throw new UnsafeTransactionViewError('Cannot safely display teleport amount')
    }
    const beneficiary = beneficiaryAccount(getArg(call.params, 'beneficiary'))

    return TransactionViewBuilder.create('Teleport ENJ')
        .withNetwork(network)
        .when(beneficiary, (b) => b.withText('Beneficiary', beneficiary))
        .withCoin('Amount', displayValue(amount), coinId)
        .build()
}
