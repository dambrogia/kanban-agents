import * as fs from 'node:fs';

/** A fresh copy of the example config, as JSON to change. */
export const exampleConfig = () => JSON.parse(
    fs.readFileSync(new URL('../example.config.json', import.meta.url), 'utf8')
);
