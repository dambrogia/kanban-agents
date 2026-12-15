import { readHostConfig, GateConfigError } from '../config.js';
import { CLIENT_USAGE, runClient } from '../client.js';
import { REFUSED, runHost } from '../host.js';
import { GateStore } from '../state.js';

/**
 * kanban-gate host: the SSH forced command on a host, reading SSH_ORIGINAL_COMMAND.
 * kanban-gate <host> <command>: on dev, sends the command to that host's gate.
 */
const [first, ...rest] = process.argv.slice(2);

if (first === undefined || first === '--help' || first === '-h') {
    console.log(CLIENT_USAGE);
    process.exit(first === undefined ? 1 : 0);
} else if (first === 'host' && rest.length === 0) {
    const configFile = process.env.KANBAN_GATE_CONFIG || '/etc/kanban-gate/config.json';

    try {
        const config = readHostConfig(configFile);
        process.exitCode = await runHost({
            command: process.env.SSH_ORIGINAL_COMMAND ?? '',
            stdin: process.stdin,
            stdout: process.stdout,
            stderr: process.stderr,
            config,
            store: new GateStore(process.env.KANBAN_GATE_STATE || '/var/lib/kanban-gate'),
            from: (process.env.SSH_CLIENT ?? '').split(' ')[0] || 'unknown',
        });
    } catch (error) {
        console.error(`REFUSED: ${error instanceof GateConfigError || error instanceof Error ? error.message : String(error)}`);
        process.exitCode = REFUSED;
    }
} else {
    process.exitCode = await runClient({ args: [first, ...rest], env: process.env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, cwd: process.cwd() });
}
