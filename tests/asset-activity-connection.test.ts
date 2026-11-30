import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const serverRequire = createRequire(require.resolve('@subsquid/graphql-server/package.json'))
const { graphql } = serverRequire('graphql')
const { mergeSchemas } = serverRequire('@graphql-tools/schema')
const { loadModel, resolveGraphqlSchema } = serverRequire('@subsquid/openreader/lib/tools')
const { SchemaBuilder } = serverRequire('@subsquid/openreader/lib/dialect/opencrud/schema')
const { loadCustomResolvers } = serverRequire('./lib/resolvers')

type IndexerQuery = {
    sql: string
    params: readonly unknown[]
    map: (rows: unknown[][]) => unknown
}

const tokenId = '2100-166'
const events = ['MarketplaceListingCreated', 'MultiTokensBurned']

async function executeActivity(
    source: string,
    variableValues: Record<string, unknown>,
    rowsFor: (query: IndexerQuery) => unknown[][]
) {
    const model = loadModel(resolveGraphqlSchema())
    const schema = mergeSchemas({
        schemas: [
            new SchemaBuilder({ model, subscriptions: false }).build(),
            await loadCustomResolvers(require.resolve('~/server-extension/asset-activity-connection')),
        ],
    })
    const queries: IndexerQuery[] = []
    const response = await graphql({
        schema,
        source,
        variableValues,
        contextValue: {
            openreader: {
                dbType: 'postgres',
                executeQuery(query: IndexerQuery) {
                    queries.push(query)
                    return Promise.resolve(query.map(rowsFor(query)))
                },
            },
        },
    })

    return { response, queries }
}

void test('asset activity uses native global offsets, counts, cursors and parameterized SQL', async () => {
    const { response, queries } = await executeActivity(
        `query Activity($tokenId: String!, $events: [String!]) {
            result: assetActivityConnection(tokenId: $tokenId, events: $events, first: 2, after: "105") {
                edges { node { id } cursor }
                totalCount
                pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            }
            sibling: accountTokenEventsConnection(orderBy: id_DESC, first: 1, where: {tokenId_eq: $tokenId}) {
                edges { node { id } }
            }
        }`,
        { tokenId, events },
        ({ sql }) => {
            if (!sql.trimStart().startsWith('WITH')) return [['unfiltered-sibling']]
            if (/SELECT count\(\*\)/i.test(sql)) return [[305]]
            return [['0000000200-abcde-000001'], ['0000000199-abcde-000001'], ['0000000198-abcde-000001']]
        }
    )

    assert.equal(response.errors, undefined)
    assert.deepEqual(JSON.parse(JSON.stringify(response.data)), {
        result: {
            edges: [
                { node: { id: '0000000200-abcde-000001' }, cursor: '106' },
                { node: { id: '0000000199-abcde-000001' }, cursor: '107' },
            ],
            totalCount: 305,
            pageInfo: { hasNextPage: true, hasPreviousPage: true, startCursor: '106', endCursor: '107' },
        },
        sibling: { edges: [{ node: { id: 'unfiltered-sibling' } }] },
    })

    const activityQueries = queries.filter(({ sql }) => sql.trimStart().startsWith('WITH'))
    assert.equal(activityQueries.length, 2)
    for (const query of activityQueries) {
        assert.match(query.sql, /UNION ALL/i)
        assert.doesNotMatch(query.sql, /2100-166|MarketplaceListingCreated|MultiTokensBurned/)
        assert.deepEqual(query.params.slice(-2), [tokenId, events])
    }
    const page = activityQueries.find(({ sql }) => /\bOFFSET\b/i.test(sql))
    assert.ok(page)
    assert.match(page.sql, /LIMIT 3 OFFSET 105\b/i)
    const sibling = queries.find(({ sql }) => !sql.trimStart().startsWith('WITH'))
    assert.deepEqual(sibling?.params, [tokenId])
    assert.equal(queries.length, 3)
})

void test('asset activity leaves counts optional and preserves empty deep-page cursors', async () => {
    const { response, queries } = await executeActivity(
        `query Activity($tokenId: String!, $events: [String!], $count: Boolean!) {
            result: assetActivityConnection(tokenId: $tokenId, events: $events, first: 10, after: "1000") {
                edges { node { id } }
                totalCount @include(if: $count)
                pageInfo { hasNextPage endCursor }
            }
        }`,
        { tokenId, events, count: false },
        () => []
    )

    assert.equal(response.errors, undefined)
    assert.deepEqual(JSON.parse(JSON.stringify(response.data)), {
        result: { edges: [], pageInfo: { hasNextPage: false, endCursor: '' } },
    })
    assert.equal(queries.length, 1)
    assert.match(queries[0]?.sql ?? '', /LIMIT 11 OFFSET 1000\b/i)
})

void test('asset activity only filters the root collection of activity rows', async () => {
    const nestedTokenId = '5000-1'
    const { response, queries } = await executeActivity(
        `query Activity($tokenId: String!, $events: [String!], $nestedTokenId: String!) {
            result: assetActivityConnection(tokenId: $tokenId, events: $events, first: 1, after: "105") {
                edges {
                    node {
                        id
                        from {
                            id
                            otherActivity: tokenEvents(where: {tokenId_eq: $nestedTokenId}, limit: 1) { id }
                        }
                    }
                }
            }
        }`,
        { tokenId, events, nestedTokenId },
        () => []
    )

    assert.equal(response.errors, undefined)
    assert.equal(queries.length, 1)
    const [{ sql, params }] = queries
    assert.match(sql, /FROM "asset_activity_matches" AS "account_token_event"/)
    assert.match(sql, /FROM "account_token_event" AS "account_token_event_\d+"/)
    assert.deepEqual(params, [nestedTokenId, tokenId, events])
})

void test('asset activity preserves the distinction between omitted and null event filters', async () => {
    const { response, queries } = await executeActivity(
        `query Activity($tokenId: String!) {
            omitted: assetActivityConnection(tokenId: $tokenId, first: 1) {
                edges { node { id } }
            }
            explicit: assetActivityConnection(tokenId: $tokenId, events: null, first: 1) {
                edges { node { id } }
            }
        }`,
        { tokenId },
        ({ params }) => (params.at(-1) === null ? [['otherwise-matching-activity']] : [])
    )

    assert.equal(response.errors, undefined)
    assert.deepEqual(JSON.parse(JSON.stringify(response.data)), {
        omitted: { edges: [{ node: { id: 'otherwise-matching-activity' } }] },
        explicit: { edges: [] },
    })
    assert.deepEqual(
        queries.map(({ params }) => params),
        [
            [tokenId, null],
            [tokenId, []],
        ]
    )
})
