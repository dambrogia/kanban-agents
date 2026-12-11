import { type KanbanConfig } from './config.js';
import {FileStructure} from './file-structure.js';
import * as fs from 'node:fs'

export class Status {
    private fileStructure: FileStructure;
    private config: KanbanConfig;

    public board: string | null = null;
    public column: string | null = null;
    public id: string | null = null;

    factory = (): Status => new Status(this.fileStructure, this.config);

    constructor(structure: FileStructure, config: KanbanConfig) {
        this.fileStructure = structure;
        this.config = config;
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

    tickets(): string[] {
        this.setOrFail();

        const dir = this.structure((fs) => fs.tickets({
            board: this.board as string,
            column: this.column as string,
            status: this.id as string
        }));

        return this.fileStructure.childDirs(dir);
    }

    edges(): string[] {
        if (! this.exists()) {
            return [];
        }

        return this.config.boards[this.board || '']
            ?.columns[this.column || '']
            ?.statuses[this.id || '']
            ?.edges || [];
    }

    create() {
        this.setOrFail();

        const dir = this.structure((fs) => fs.status({
            board: this.board as string,
            column: this.column as string,
            status: this.id as string
        }));

        fs.mkdir(dir, { recursive: true }, () => undefined)
    }
}
