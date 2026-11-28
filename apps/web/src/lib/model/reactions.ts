import type { ThreadSource } from './types.ts';

/** An emoji reaction a comment can take. `github`: GitHub has it too, so a GitHub thread can take it. */
export interface Reaction {
    readonly emoji: string;
    readonly name: string;
    readonly github: boolean;
}

/** GitHub's eight reactions, in GitHub's order, then ours. */
export const REACTIONS: readonly Reaction[] = [
    { emoji: '👍', name: 'Thumbs up', github: true },
    { emoji: '👎', name: 'Thumbs down', github: true },
    { emoji: '😄', name: 'Laugh', github: true },
    { emoji: '🎉', name: 'Hooray', github: true },
    { emoji: '😕', name: 'Confused', github: true },
    { emoji: '❤️', name: 'Heart', github: true },
    { emoji: '🚀', name: 'Rocket', github: true },
    { emoji: '👀', name: 'Eyes', github: true },
    { emoji: '🔥', name: 'Fire', github: false },
    { emoji: '❓', name: 'Question', github: false },
];

/** The reactions a thread from `source` offers: GitHub's only on a GitHub thread, all of them on a team thread. */
export function reactionsFor(source: ThreadSource): readonly Reaction[] {
    return source === 'github' ? REACTIONS.filter(r => r.github) : REACTIONS;
}

/** The reaction `emoji` is, or undefined when it is none of `REACTIONS`. */
export function reactionOf(emoji: string): Reaction | undefined {
    return REACTIONS.find(r => r.emoji === emoji);
}
