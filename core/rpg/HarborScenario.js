/** Original test scene and lightweight percentile rules; not a complete licensed RPG ruleset. */
export function harborScenario() {
    return {
        ruleset: 'soma-percentile-v1', title: 'The General’s Missing Orders',
        sceneId: 'hall', minutes: 0, alert: 0, paused: false,
        locations: {
            hall: { id: 'hall', name: 'Harbor headquarters hallway',
                description: 'Rain taps the headquarters windows. Beyond the office door, a desk lamp burns.', exits: ['office'] },
            office: { id: 'office', name: 'The general’s office',
                description: 'A scarred desk faces the harbor; rain streaks the tall windows.', exits: ['hall'] }
        },
        characters: {},
        npcs: {
            general: { id: 'general', name: 'General Voss', locationId: 'office', hp: 6, maxHp: 6,
                inventory: { revolver: 1 }, persona: 'Clipped, formal sentences; protective of his reputation.',
                privateGoal: 'Recover the forged orders without admitting that he signed the originals.' }
        },
        facts: [
            { id: 'missing-orders', text: 'Orders for the harbor patrol have gone missing. The party has been asked to investigate.',
                visibility: 'public', knownBy: [], locationId: 'hall', priority: 80, sourceEventId: 'origin' },
            { id: 'desk-letter', text: 'A carbon copy in the desk identifies Warehouse Seven as the destination of the missing patrol.',
                visibility: 'private', knownBy: ['general'], locationId: 'office', priority: 90, sourceEventId: 'origin' },
            { id: 'forgery', text: 'Voss knowingly signed forged orders to cover a shipment of contraband medicine.',
                visibility: 'keeper', knownBy: ['general'], locationId: 'office', priority: 60, sourceEventId: 'origin' },
            { id: 'keeper-twist', text: 'The warehouse custodian has hidden a second ledger beneath the eastern pier.',
                visibility: 'keeper', knownBy: [], locationId: 'office', priority: 50, sourceEventId: 'origin' }
        ]
    };
}
