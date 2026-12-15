import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LEVELS, validateConfig } from '#src/config';
import { exampleConfig } from './support.js';

/** The JSON schema for editors, which has to describe the same config as the zod schema the server checks. */
const schema = JSON.parse(fs.readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'));

describe('config.schema.json', () => {
    it('has the same top-level fields as the config', () => {
        const config = validateConfig(exampleConfig());

        expect(Object.keys(schema.properties).sort()).toEqual([...Object.keys(config), 'workflows'].sort());
        expect(schema.required).toEqual(['boards']);
    });

    it('describes each sink with the fields the config takes', () => {
        const sinks = Object.fromEntries(schema.$defs.sink.oneOf.map((sink: any) => [sink.properties.type.const, sink]));
        const config = validateConfig({
            ...exampleConfig(),
            notify: [
                { type: 'telegram', name: 'phone', levels: ['action'], botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: 'http://127.0.0.1:1' },
                { type: 'webhook', levels: ['critical'], url: 'https://example.com/hook', secretEnv: 'HOOK_SECRET' },
                { type: 'command', levels: ['warn'], run: 'notify-sms' },
            ],
            watch: { dispatcherSilentMinutes: 5, archiveDays: 30 },
        });

        for (const sink of config.notify) {
            expect(Object.keys(sinks[sink.type].properties).sort()).toEqual(expect.arrayContaining(Object.keys(sink).sort()));
        }

        expect(Object.keys(sinks).sort()).toEqual(['command', 'telegram', 'webhook']);
        expect(sinks.telegram.properties.levels.items.enum).toEqual([...LEVELS]);
        expect(Object.keys(schema.properties.watch.properties).sort()).toEqual(Object.keys(config.watch).sort());
        // exactly one of url and urlEnv, as the config checks
        expect(sinks.webhook.oneOf).toEqual([{ required: ['url'] }, { required: ['urlEnv'] }]);
        expect(sinks.webhook.properties.urlEnv).toBeDefined();
        expect(schema.properties.watch.properties.dispatcherSilentMinutes.minimum).toBe(2);
    });

    it('matches the example config, which has neither notify nor watch', () => {
        const config = validateConfig(exampleConfig());

        expect(config.notify).toEqual([]);
        expect(config.watch).toEqual({ dispatcherSilentMinutes: 15 });
    });
});
