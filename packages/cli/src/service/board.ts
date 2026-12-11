import { type KanbanConfig } from './config.js';
import {FileStructure} from './file-structure.js';
import * as fs from 'node:fs'

export class Board {
    private fileStructure: FileStructure;
    private config: KanbanConfig;

    public id: string | null = null;

    factory = (): Board => new Board(this.fileStructure, this.config);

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
    }

    exists() {
        this.setOrFail();

        const dir = this.structure((fs) => fs.board({board: this.id as string}));
        return fs.existsSync(dir);
    }

    all(): string[] {
        const dir = this.structure((fs) => fs.boards());
        return this.fileStructure.childDirs(dir);
    }

    columns(): string[] {
        this.setOrFail();

        const dir = this.structure((fs) => fs.columns({board: this.id as string}));
        return this.fileStructure.childDirs(dir);
    }

    create(): void {
        this.setOrFail();
        const dir = this.structure((fs) => fs.columns({board: this.id as string}));
        fs.mkdir(dir, {recursive: true}, () => undefined)
    }
}
