// Types for probes.js, whose functions run inside the engine's page.

export const PROBE_PLUGIN: string;
export function probeApi(arg: { paths: string[] }): Promise<unknown>;
export function probeRender(arg: { paths: string[] }): Promise<unknown>;
export function probeLoad(arg: { id: string; baseRibbon: string[]; baseViews: string[] }): Promise<unknown>;
export function probeBase(): Promise<unknown>;
export function probeCommands(arg: { id: string }): Promise<unknown>;
export function probeCommand(arg: { command: string; note: string; line: number }): Promise<unknown>;
export function probeSettings(arg: { id: string }): Promise<unknown>;
export function probeViews(arg: { views: string[] }): Promise<unknown>;
