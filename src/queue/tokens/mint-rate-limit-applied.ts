import type { IRedisClient } from 'bullmq'
import type { Block } from '~/contexts'
import type { SnsEvent } from '~/util/sns'
import config from '~/util/config'
import { isRelay } from '~/util/tools'

export type AppliedNotifications = {
    client: Pick<IRedisClient, 'hgetall' | 'hset' | 'hdel'>
    key: string
    observationsKey: string
}
export type MintRateLimitObservation = Pick<Block, 'height' | 'hash'>
export type AppliedNotificationPayload = SnsEvent | { event: SnsEvent; observation: MintRateLimitObservation }

export async function appliedNotifications(): Promise<AppliedNotifications | undefined> {
    if (!config.amazonSns.topicArn || isRelay()) return
    const { TokensQueue } = await import('~/queue')
    const key = TokensQueue.toKey(`mint-rate-limit-applied:${config.chainName}`)
    return { client: await TokensQueue.client, key, observationsKey: `${key}:observed` }
}

export async function preserveAppliedNotification(
    notifications: AppliedNotifications,
    event: SnsEvent,
    { height, hash }: MintRateLimitObservation
): Promise<void> {
    // Keep observations for different forks separate until the worker can check finality.
    const payload: AppliedNotificationPayload = { event, observation: { height, hash } }
    await notifications.client.hset(notifications.observationsKey, { [`${event.id}:${hash}`]: JSON.stringify(payload) })
}
