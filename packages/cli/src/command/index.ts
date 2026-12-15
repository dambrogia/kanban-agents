import { config, token, whoami } from '#src/command/admin';
import { exportServer, importServer } from '#src/command/archive';
import { backup } from '#src/command/backup';
import { board } from '#src/command/board';
import { dispatch } from '#src/command/dispatch';
import { search } from '#src/command/search';
import { skills } from '#src/command/skills';
import { ticket } from '#src/command/ticket';

export default [board, ticket, search, dispatch, config, token, whoami, exportServer, importServer, backup, skills];
