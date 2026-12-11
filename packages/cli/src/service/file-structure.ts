import { readdirSync, existsSync, mkdirSync } from "fs";
import { mkdir } from "fs/promises";

type BoardArgs = { board: string; };
type ColumnArgs = BoardArgs & { column: string; };
type StatusArgs = ColumnArgs & { status: string; };
type TicketArgs = BoardArgs & { ticket: string };

export class FileStructure {
    boards = () => `boards`;
    board = (args: BoardArgs) => `${this.boards()}/${args.board}`;

    columns = (args: BoardArgs) => `${this.board(args)}/columns`;
    column = (args: ColumnArgs) => `${this.columns(args)}/columns/${args.column}`;

    statuses = (args: ColumnArgs) => `${this.column(args)}/statuses`;
    status = (args: StatusArgs) => `${this.statuses(args)}/status/${args.status}`;

    tickets = (args: BoardArgs) => `${this.board(args)}/tickets`;
    ticket = (args: TicketArgs) => `${this.tickets(args)}/${args.ticket}`;

    async mkdir(path: string): Promise<void> {
        mkdir(path, {recursive: true});
    }

    childDirs (dir: string): string[] {
        if (! existsSync(dir)) {
            return [];
        }

        return readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    }
}
