import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'

const graphqlRequire = createRequire(require.resolve('@subsquid/graphql-server'))
const { graphql } = graphqlRequire('graphql')
const { Server } = graphqlRequire('./server')

const ACCOUNT = '0x2224e55abccbf96a83004fbf541ba6e57c58dca5d0e3ac784408f784f4f3b65d'

function recordingContext(count: number) {
    const statements: string[] = []

    return {
        statements,
        contextValue: {
            openreader: {
                executeQuery: (query: { sql: string; map: (rows: unknown[][]) => unknown }) => {
                    statements.push(query.sql)

                    return query.map([[count]])
                },
            },
        },
    }
}

// A count-only connection used to probe `ORDER BY <orderBy> LIMIT first + 1` before counting. With an
// `id_*` order Postgres walks the primary key and filters by account, which takes seconds for a big account.
void test('connection totalCount', async (t) => {
    const server = new Server({ dir: path.resolve(__dirname, '..'), squidStatus: false })
    server.customResolvers = () => Promise.resolve(undefined)
    const schema = await server.schema()

    await t.test('runs a single unordered count when only totalCount is requested', async () => {
        const { statements, contextValue } = recordingContext(333406)

        const result = await graphql({
            schema,
            source: `{
                tokenAccountsConnection(orderBy: id_DESC, where: { account: { id_eq: "${ACCOUNT}" } }) { totalCount }
            }`,
            contextValue,
        })

        assert.equal(result.errors, undefined)
        assert.equal(result.data.tokenAccountsConnection.totalCount, 333406)
        assert.equal(statements.length, 1)
        assert.doesNotMatch(statements[0], /ORDER BY|LIMIT/i)
    })

    await t.test('keeps the ordered page when edges are requested', async () => {
        const { statements, contextValue } = recordingContext(0)

        const result = await graphql({
            schema,
            source: `{
                tokenAccountsConnection(first: 30, orderBy: id_DESC, where: { account: { id_eq: "${ACCOUNT}" } }) {
                    totalCount
                    pageInfo { hasNextPage }
                }
            }`,
            contextValue,
        })

        assert.equal(result.errors, undefined)
        assert.match(statements[0], /ORDER BY/i)
    })
})
