import { Command } from '@commander-js/extra-typings';
import { packExport, unpackExport } from '#src/archive';
import { withClient } from '#src/command/hooks';
import { printJson } from '#src/command/output';

/** The whole server into a folder. For the owner. */
export function exportServer() {
    return new Command('export')
        .description('Save the whole server into a new folder, as one consistent state: board configs, counters, the owner\'s and '
            + 'dispatchers\' tokens, and every ticket with its markdown, attachments and log. For the owner')
        .argument('<dir>', 'a folder that doesn\'t exist yet, or is empty')
        .action((dir) => withClient(async (client) => {
            const manifest = await unpackExport(await client.admin.export(), dir);
            printJson({ dir, exportedAt: manifest.exportedAt, ...manifest.counts });
        }));
}

/** A folder from kanban export, into an empty server. For the owner. */
export function importServer() {
    return new Command('import')
        .description('Restore a folder from kanban export into an empty server: all of it, or nothing. Runs that held tickets are '
            + 'dropped, so dispatchers pick them up again. For the owner')
        .argument('<dir>', 'a folder from kanban export')
        .action((dir) => withClient(async (client) => printJson(await client.admin.import(packExport(dir).tar))));
}
