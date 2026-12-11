import { type KanbanConfig } from './config.js';
import {FileStructure} from './file-structure.js';
import * as fs from 'node:fs'

export class Column {
    private fileStructure: FileStructure;
    private config: KanbanConfig;

    public board: string | null = null;
    public id: string | null = null;

    factory = (): Column => new Column(this.fileStructure, this.config);

    constructor(structure: FileStructure, config: KanbanConfig) {
        this.fileStructure = structure;
        this.config = config;
    }

    private structure(fn: (fs: FileStructure) => string): string {
        return `${this.config.root}/${fn(this.fileStructure)}`;
    }

    private setOrFail() {
        if (this.id === null) {
            throw Error('id not set');
        }

        if (this.board === null) {
            throw Error('board not set');
        }
    }

    exists() {
        this.setOrFail();

        const dir = this.structure((fs) => fs.column({
            board: this.board as string,
            column: this.id as string
        }));

        return fs.existsSync(dir);
    }

    statuses(): string[] {
        this.setOrFail();

        const dir = this.structure((fs) => fs.column({
            board: this.board as string,
            column: this.id as string
        }));

        return this.fileStructure.childDirs(dir);
    }

    create(): void {
        this.setOrFail();

        const dir = this.structure((fs) => fs.column({
            board: this.board as string,
            column: this.id as string
        }));

        fs.mkdir(dir, {recursive: true}, () => undefined)
    }

    start(): boolean {
        this.setOrFail();

        return  this.config.boards[this.board || '']
            ?.columns[this.id || '']
            ?.start || false;
    }

    end(): boolean {
        this.setOrFail();

        return  this.config.boards[this.board || '']
            ?.columns[this.id || '']
            ?.end || false;
    }
}
