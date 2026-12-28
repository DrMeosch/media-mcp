import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { EpisodeView } from '../services/podfetch.ts';
import { isFinal, type EpisodeStatus } from '../services/podfetchFetch.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { podfetchOf } from './podfetchTarget.ts';
import { INSTANCE_PARAM_DESCRIPTION } from './resolveInstance.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

const FetchEpisodeInput = z.object({
    id: z.string().min(1).describe('The `id` of an episode row from get_media_details or search_media.'),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION)
});

const labelOf = ({ episode, podcast }: EpisodeView): string => {
    const facts = [...(episode.date === undefined ? [] : [episode.date]), ...(episode.minutes === undefined ? [] : [`${episode.minutes} min`])];
    return `${episode.title} of ${podcast}${facts.length === 0 ? '' : ` (${facts.join(', ')})`}`;
};

const factsOf = (status: EpisodeStatus): Readonly<Record<string, unknown>> => ({ ...status });

/**
 * Downloads an episode and makes sure it has a transcript, in one call. The
 * work goes on after the answer; `get_transcript` follows it. Asking again is
 * always safe: a finished or running episode is only reported on.
 */
export function registerFetchEpisode(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'fetch_episode',
        title: 'Fetch a podcast episode',
        description:
            "Downloads a podcast episode and gets its transcript: the publisher's own if the feed has one, otherwise it is transcribed. It runs on after the answer; follow it with get_transcript. When the user has not clearly named one episode, ask them which one first. An episode that is ready or under way is only reported, never transcribed twice. `state: \"refused\"` means the settings do not allow transcribing it, with the `reason`.",
        inputSchema: FetchEpisodeInput,
        service: args => podfetchOf(adapters, args.instance).id,
        operation: 'fetch_episode',
        tier: 'safe',

        async plan({ id, instance }): Promise<WritePlan> {
            const adapter = podfetchOf(adapters, instance);
            const view = await adapter.episode(id);
            const { status, episode } = view;
            const label = labelOf(view);
            const target = `${adapter.id}:${id}`;
            const facts = factsOf(status);

            if (status.state === 'ready') {
                return { target, summary: `${label} already has its transcript. Read it with get_transcript.`, effects: [], noop: true, facts };
            }
            if (isFinal(status)) {
                return { target, summary: `${label} cannot be transcribed. ${status.message ?? ''}`.trim(), effects: [], noop: true, facts };
            }
            if (adapter.isWatched(id)) {
                return { target, summary: `${label} is already being fetched. ${status.message ?? ''}`.trim(), effects: [], noop: true, facts };
            }

            if (status.state === 'queued' || status.state === 'transcribing') {
                return {
                    target,
                    summary: `Keep watching ${label}, which PodFetch is already transcribing.`,
                    effects: ['Starts nothing twice. If the speech service turns out to be busy, it is asked again until the episode has waited 6 hours.'],
                    args: { id },
                    facts
                };
            }
            return {
                target,
                summary: `Fetch ${label} and get its transcript.`,
                effects: [
                    ...(status.state === 'failed' ? [`Tries again after a failure. ${status.message ?? ''}`.trim()] : []),
                    episode.audio && status.reason !== 'no_audio' ? 'The audio is already there.' : 'PodFetch downloads the audio, using disk space and bandwidth.',
                    "Uses the publisher's transcript if the feed has one, otherwise the speech service transcribes the audio, which can take a while.",
                    ...adapter.transcriptionDoubts(view)
                ],
                args: { id },
                facts
            };
        },

        async apply(_plan, { id, instance }) {
            const view = await podfetchOf(adapters, instance).fetchEpisode(id);
            return { ...view.status };
        },

        facts: outcome => factsOf(outcome as EpisodeStatus),

        applied: (outcome, plan) => {
            const { state, message } = outcome as EpisodeStatus;
            return `Started. ${plan.summary} State: ${state}.${message === undefined ? '' : ` ${message}`}`;
        },

        followUps: (_outcome, { id, instance }) => [
            {
                tool: 'get_transcript',
                arguments: { id, ...(instance === undefined ? {} : { instance }), wait_seconds: 120 },
                why: 'It waits for the transcript and returns it, or says how far it is.'
            }
        ]
    });
}
