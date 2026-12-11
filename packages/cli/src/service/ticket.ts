import * as fs from 'node:fs'
import {FileStructure} from '#src/service/file-structure';
import {Status} from '#src/service/status';
import {type KanbanConfig} from '#src/service/config';
import { title } from 'node:process';

export class Ticket {
    private fileStructure: FileStructure;
    private config: KanbanConfig;
    private statusService: Status;

    public board: string | null = null;
    public column: string | null = null;
    public status: string | null = null;
    public id: string | null = null;

    constructor(
        structure: FileStructure,
        config: KanbanConfig,
        status: Status
    ) {
        this.fileStructure = structure;
        this.config = config;
        this.statusService = status
    }

    private structure(fn: (fs: FileStructure) => string): string {
        return `${this.config.root}/${fn(this.fileStructure)}`;
    }

    private setOrFail() {
        ['id', 'board', 'column'].forEach(prop => {
            if (! Object.hasOwn(this, prop)) {
                throw Error('id not set');
            }
        });
    }

    exists() {
        this.setOrFail();

        const dir = this.structure((fs) => fs.column({
            board: this.board as string,
            column: this.id as string
        }));

        return fs.existsSync(dir);
    }

    create(args: TicketCreate) {
        this.setOrFail();

        if (this.exists()) {
            throw Error('Ticket already exists')
        }

        const file = this.structure((fs) => fs.ticket({
            board: this.board as string,
            ticket: this.id as string,
        }));

        fs.writeFileSync(`${file}.md`, `${this.buildHeader(args)}\n${args.content}`);
    }

    update(args: Omit<TicketCreate, 'key' | 'status'>) {

    }

    move(status: string): void {

    }

    edges(): string[] {
        this.setOrFail();

        const status = new Status(this.fileStructure, this.config);

        status.board = this.board
        status.column = this.column
        status.id = this.status

        return status.edges();
    }

    private buildHeader(args: TicketCreate): string {
        let str = '---\n';

        for (const [key, value] of Object.entries(args)) {
            if (['key', 'status', 'priority'].includes(key)) {
                str += `${key} | ${value}\n`;
            } else if (key === 'meta') {
                for (const [key, ] of Object.entries(args.meta)) {
                    if (key === 'tags') {
                        str += (args.meta.tags?.join(', ') || ' ') + '\n';
                    }
                }
            }
        }

        return `${str}---\n`;
    }
}

type TicketCreate = {
    key: string;
    title: string;
    status: string;
    priority: number;
    meta: Record<string, string | number> & {
        tags? : string[];
        createdAt: string;
        updatedAt: string;
    },
    content: string;
}
