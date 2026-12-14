import type { AttachmentInfo as StoredAttachment, LogEntry, TicketMeta, TicketView } from '@kanban-agents/core';
import type { TicketDetails, TicketSummary } from '@kanban-agents/api';

/** The ticket without its markdown or visit counts, and what the rules say about it. */
export function summary({ ticket, column, blocked, looping }: TicketView<TicketMeta>): TicketSummary {
    const { visits: _visits, createdByToken: _token, ...meta } = ticket;
    // single tickets come with their markdown, lists without
    const { content: _content, ...shown } = meta as typeof meta & { content?: string };

    return { ...shown, column, blocked, looping, archived: ticket.archivedAt !== null };
}

export function details(view: TicketView, attachments: StoredAttachment[], log: LogEntry[]): TicketDetails {
    return {
        ...summary(view),
        visits: view.visits,
        attachments,
        blockedBy: view.blockers,
        edges: view.edges,
        full: view.fullEdges,
        log,
    };
}

