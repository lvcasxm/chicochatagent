import {
  myTicketsResponseSchema,
  ticketUpdatesResponseSchema,
  transcriptResponseSchema,
  type MyTicketsResponse,
  type TicketUpdate,
  type TranscriptResponse,
} from '@chicochat/shared';
import { ApiError, call } from './api';

export async function fetchMyTickets(): Promise<MyTicketsResponse> {
  const response = await call('/api/tickets/mine');
  if (!response.ok) throw new ApiError(response.status);
  return myTicketsResponseSchema.parse(await response.json());
}

/** Respostas da equipe e solução de um chamado, do mais antigo ao mais recente. */
export async function fetchTicketUpdates(ticketId: string): Promise<TicketUpdate[]> {
  const response = await call(`/api/tickets/mine/${encodeURIComponent(ticketId)}/updates`);
  if (!response.ok) throw new ApiError(response.status);
  return ticketUpdatesResponseSchema.parse(await response.json()).updates;
}

export async function fetchTranscript(token: string): Promise<TranscriptResponse> {
  const response = await call(`/api/transcripts/${encodeURIComponent(token)}`);
  if (!response.ok) throw new ApiError(response.status);
  return transcriptResponseSchema.parse(await response.json());
}

/** Endereço da imagem anexada a uma mensagem da transcrição (mesmas regras de acesso dela). */
export function transcriptImageUrl(token: string, messageId: string): string {
  return `/api/transcripts/${encodeURIComponent(token)}/images/${encodeURIComponent(messageId)}`;
}
