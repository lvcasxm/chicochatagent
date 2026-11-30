import { z } from 'zod';

/** Rótulos dos status do GLPI (RF-052). Os ids 2 e 3 são "em atendimento" (planejado ou atribuído). */
export const TICKET_STATUS_LABELS: Readonly<Record<number, string>> = {
  1: 'Novo',
  2: 'Em atendimento',
  3: 'Em atendimento',
  4: 'Pendente',
  5: 'Solucionado',
  6: 'Fechado',
};

export const URGENCY_LABELS: Readonly<Record<number, string>> = {
  1: 'Muito baixa',
  2: 'Baixa',
  3: 'Média',
  4: 'Alta',
  5: 'Muito alta',
};

export const myTicketSchema = z.object({
  /** Número do chamado (protocolo). */
  id: z.string(),
  title: z.string(),
  /** Nulo quando o GLPI não respondeu e só há o registro local. */
  statusLabel: z.string().nullable(),
  createdAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  urgencyLabel: z.string().nullable(),
  /** Texto plano: nunca HTML nem markdown vindos do GLPI (S-06). */
  description: z.string().nullable(),
});
export type MyTicket = z.infer<typeof myTicketSchema>;

/**
 * Por que a lista pode estar incompleta: o usuário não tem cadastro no GLPI, ou o GLPI não
 * respondeu. Nos dois casos a lista traz o que o sistema registrou localmente (RF-053).
 */
export const MY_TICKETS_NOTICES = ['requester_not_found', 'glpi_unavailable'] as const;

export const myTicketsResponseSchema = z.object({
  tickets: z.array(myTicketSchema),
  notice: z.enum(MY_TICKETS_NOTICES).nullable(),
});
export type MyTicketsResponse = z.infer<typeof myTicketsResponseSchema>;

/** Uma resposta da equipe no chamado (acompanhamento) ou a solução, em texto plano. */
export const ticketUpdateSchema = z.object({
  kind: z.enum(['followup', 'solution']),
  /** Escrito pela própria pessoa (ela também pode responder pelo GLPI). */
  fromYou: z.boolean(),
  /** Texto plano: nunca HTML nem markdown vindos do GLPI (S-06). */
  text: z.string(),
  at: z.iso.datetime().nullable(),
});
export type TicketUpdate = z.infer<typeof ticketUpdateSchema>;

export const ticketUpdatesResponseSchema = z.object({
  /** Do mais antigo para o mais recente. Os acompanhamentos privados da equipe não vêm. */
  updates: z.array(ticketUpdateSchema),
});
export type TicketUpdatesResponse = z.infer<typeof ticketUpdatesResponseSchema>;

export const transcriptResponseSchema = z.object({
  ticketId: z.string().nullable(),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  requesterName: z.string().nullable(),
  sector: z.string().nullable(),
  openedAt: z.iso.datetime(),
  messages: z.array(
    z.object({
      role: z.enum(['user', 'assistant']),
      content: z.string(),
      at: z.iso.datetime(),
      /** Mensagem com imagem: servida em `/api/transcripts/:token/images/:imageMessageId`. */
      imageMessageId: z.uuid().optional(),
    }),
  ),
});
export type TranscriptResponse = z.infer<typeof transcriptResponseSchema>;
