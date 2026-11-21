import { getComputerFileDiscovery } from './ComputerFileDiscovery.js';

const str = { type: 'string', minLength: 1, maxLength: 1000 };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// Only trusted ingress supplies this capability. A goal or tool argument cannot
// enable computer access. No mutation or raw shell tool is added here.
export function computerDiscoveryTools({ service, ownerId, signal }) {
    return {
        computer_roots: { readOnly: true, description: 'Discover mounted local-computer search roots and exclusions.', parameters: schema({}), execute: () => service.listRoots() },
        computer_search: { readOnly: true, description: 'Find filenames or literal text across the computer. Case-insensitive. Returns absolute paths, line excerpts, exact coverage and a continuation cursor. Use that cursor to continue an incomplete search.',
            parameters: schema({ query: str, namePattern: str, mode: { enum: ['name', 'content', 'both'] }, root: str, cursor: str,
                maxResults: { type: 'integer', minimum: 1, maximum: 100 }, includeGenerated: { type: 'boolean' } }),
            execute: args => service.search(args, { ownerId, signal }) },
        computer_read: { readOnly: true, description: 'Read a discovered absolute text-file path on the computer. Credential and system contents are excluded.',
            parameters: schema({ path: str, startLine: { type: 'integer', minimum: 1 }, maxLines: { type: 'integer', minimum: 1, maximum: 300 } }, ['path']),
            execute: args => service.read(args, { signal }) },
        computer_list: { readOnly: true, description: 'Inspect a discovered absolute computer directory.',
            parameters: schema({ directory: str, maxResults: { type: 'integer', minimum: 1, maximum: 200 } }, ['directory']), execute: args => service.list(args) },
    };
}

export function registerComputerDiscoveryTools(registry, system) {
    const service = getComputerFileDiscovery(system);
    for (const [name, definition] of Object.entries(computerDiscoveryTools({ service, ownerId: 'manifest' }))) {
        registry.registerTool({ name, ...definition,
            execute: async (args, context = {}) => {
                if (context.actor !== 'DiscordOperator' && !(context.trustedActionAuthority === true && context.owner === true)) {
                    throw new Error('Computer file discovery requires authenticated owner authority.');
                }
                const normalized = name === 'computer_search' && args.namePattern && !args.query
                    ? { ...args, query: args.namePattern, mode: args.mode || 'name' } : args;
                return computerDiscoveryTools({ service, ownerId: `${context.actor || 'owner'}:${context.sessionId || 'computer'}`, signal: context.signal })[name].execute(normalized);
            }
        });
    }
}
