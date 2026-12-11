import {Command} from 'commander';

export function create() {
    return new Command('create')
        .description('Create a new board')
        .argument('<id>', 'Board ID')
        .action((id: string) => { });
}
