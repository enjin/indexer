import 'reflect-metadata'
import { Arg, Ctx, Field, Info, Int, ObjectType, Query, Resolver, type ResolverData } from 'type-graphql'

interface IndexerQuery<Result> {
    readonly sql: string
    readonly params: unknown[]
    map(rows: unknown[][]): Result
}

interface ActivityContext {
    openreader: {
        executeQuery<Result>(query: IndexerQuery<Result>): Promise<Result>
    }
}

// Subsquid merges this type with its generated connection and keeps the full activity projection.
@ObjectType('AccountTokenEventsConnection')
class AssetActivityConnection {
    @Field(() => Int)
    totalCount!: number
}

@Resolver()
export class AssetActivityConnectionResolver {
    @Query(() => AssetActivityConnection)
    assetActivityConnection(
        @Arg('tokenId', () => String) tokenId: string,
        @Arg('events', () => [String], { nullable: true }) events: string[] | null | undefined,
        @Arg('first', () => Int, { nullable: true }) first: number | null | undefined,
        @Arg('after', () => String, { nullable: true }) after: string | null | undefined,
        @Ctx() context: ActivityContext,
        @Info() info: ResolverData['info']
    ): unknown {
        if (first != null && first > 1000) {
            throw new Error('first must not exceed 1000')
        }

        const connection = info.schema.getQueryType()?.getFields().accountTokenEventsConnection
        const resolveConnection = connection?.resolve
        if (!resolveConnection) {
            throw new Error('Generated account token activity connection is unavailable')
        }

        // OpenReader's name_in treats an explicit null as a list with no matching names.
        const eventNames = events === null ? [] : (events ?? null)
        const openreader = {
            ...context.openreader,
            executeQuery: <Result>(query: IndexerQuery<Result>) =>
                context.openreader.executeQuery(filterActivityQuery(query, tokenId, eventNames)),
        }

        return resolveConnection(null, { first, after, orderBy: ['id_DESC'] }, { ...context, openreader }, info)
    }
}

function filterActivityQuery<Result>(
    query: IndexerQuery<Result>,
    tokenId: string,
    events: string[] | null
): IndexerQuery<Result> {
    // Keep nested AccountTokenEvent relations attached to the original table.
    const source = 'FROM "account_token_event" AS "account_token_event"'
    const sourceIndex = query.sql.indexOf(source)
    if (sourceIndex === -1 || sourceIndex !== query.sql.lastIndexOf(source)) {
        throw new Error('Unexpected generated account token event source')
    }

    const tokenParam = `$${query.params.length + 1}`
    const eventsParam = `$${query.params.length + 2}`
    const eventFilter = `(${eventsParam}::text[] IS NULL OR event.name = ANY(${eventsParam}::text[]))`

    // The generated page and count read the filtered rows. Each branch can use its own token ID index.
    return {
        sql: `WITH "asset_activity_matches" AS (
            SELECT activity.*
            FROM event
            JOIN account_token_event activity ON activity.event_id = event.id
            WHERE event.token_id = ${tokenParam}
              AND ${eventFilter}
            UNION ALL
            SELECT activity.*
            FROM account_token_event activity
            LEFT JOIN event ON event.id = activity.event_id
            WHERE activity.token_id = ${tokenParam}
              AND event.token_id IS DISTINCT FROM ${tokenParam}
              AND ${eventFilter}
        )
        ${query.sql.replace(source, 'FROM "asset_activity_matches" AS "account_token_event"')}`,
        params: [...query.params, tokenId, events],
        map: query.map.bind(query),
    }
}
