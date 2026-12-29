// Prism's grammars add themselves to `window.Prism`; their packages have no typings.
declare module 'prismjs/components/*';

// The npm package of Node's event emitter for browsers, which has no typings of its own.
declare module 'events' {
    const EventEmitter: new () => object;
    export default EventEmitter;
}
