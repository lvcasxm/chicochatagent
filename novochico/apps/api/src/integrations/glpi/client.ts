import type { GlpiConfig } from '../../config';
import {
  GlpiError,
  type GlpiClient,
  type GlpiFile,
  type GlpiTicket,
  type GlpiTicketInput,
  type GlpiUpdate,
} from './glpi';

export interface GlpiHttpOptions {
  config: GlpiConfig;
  /** Só para testes: relógio e `fetch`. */
  now?: () => number;
  fetch?: typeof fetch;
}

/** Renova o token um minuto antes de vencer (G.2). */
const TOKEN_MARGIN_MS = 60_000;

/**
 * Erros de rede que garantem que nada chegou ao GLPI (a conexão nem abriu). Qualquer outra falha
 * depois de enviar o pedido é tratada como resultado desconhecido.
 */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

function networkErrorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** Escapa o valor para um filtro RSQL: entre aspas, com `\` e `"` protegidos. */
export function rsqlValue(value: string): string {
  return `"${value.split('\\').join('\\\\').split('"').join('\\"')}"`;
}

/** Variações do filtro de e-mail vistas no sistema anterior, até `PEND-05` confirmar uma só. */
const REQUESTER_FILTERS = ['emails.email==', 'emails.email=ilike='] as const;

function asId(value: unknown): number | null {
  const id = typeof value === 'string' ? Number(value) : value;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
}

/** A lista de usuários pode vir em `data`, `data.items`, `data.data` ou na raiz. */
function firstUserId(body: unknown): number | null {
  const root = body as { data?: unknown } | unknown[] | null;
  const candidates: unknown[] = [];
  if (Array.isArray(root)) candidates.push(root);
  const data = Array.isArray(root) ? undefined : root?.data;
  if (Array.isArray(data)) candidates.push(data);
  if (data && typeof data === 'object') {
    const inner = data as { items?: unknown; data?: unknown };
    candidates.push(inner.items, inner.data);
  }
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = asId((item as { id?: unknown } | null)?.id);
      if (id !== null) return id;
    }
  }
  return null;
}

/** A lista pode vir na raiz, em `data`, `data.items` ou `data.data` (G.7). */
function extractList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const data = (body as { data?: unknown } | null)?.data;
  if (Array.isArray(data)) return data;
  const inner = data as { items?: unknown; data?: unknown } | null | undefined;
  if (Array.isArray(inner?.items)) return inner.items as unknown[];
  if (Array.isArray(inner?.data)) return inner.data as unknown[];
  return [];
}

/** O status pode vir como número ou como objeto `{ id }`. */
function idOf(value: unknown): number | null {
  return asId(value) ?? asId((value as { id?: unknown } | null)?.id);
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function toUpdate(kind: GlpiUpdate['kind'], item: unknown): GlpiUpdate | null {
  const raw = item as Record<string, unknown> | null;
  if (asId(raw?.id) === null) return null;
  return {
    kind,
    content: text(raw?.content),
    date: text(raw?.date) ?? text(raw?.date_creation),
    authorId: idOf(raw?.user),
    // Na dúvida, privado: um valor fora do esperado não pode expor nota interna da equipe.
    isPrivate: kind === 'followup' && raw?.is_private !== false && raw?.is_private !== 0,
  };
}

function toTicket(item: unknown): GlpiTicket | null {
  const raw = item as Record<string, unknown> | null;
  const id = asId(raw?.id);
  if (id === null) return null;
  const urgency = asId(raw?.urgency);
  return {
    id: String(id),
    title: text(raw?.name) ?? '',
    statusId: idOf(raw?.status),
    createdAt: text(raw?.date) ?? text(raw?.date_creation),
    updatedAt: text(raw?.date_mod),
    urgency,
    content: text(raw?.content),
  };
}

/** Cliente HTTP do GLPI 11 (API de alto nível). */
export function createGlpiClient(options: GlpiHttpOptions): GlpiClient {
  const { config } = options;
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? fetch;

  let token: { value: string; expiresAt: number } | null = null;
  /** Uma renovação por vez: chamadas simultâneas aguardam a mesma (B-08). */
  let refreshing: Promise<string> | null = null;

  async function requestToken(): Promise<string> {
    let response: Response;
    try {
      response = await doFetch(`${config.url}${config.tokenPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'password',
          client_id: config.clientId,
          client_secret: config.clientSecret,
          username: config.username,
          password: config.password,
          scope: 'api user',
        }),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      throw new GlpiError('GLPI_UNAVAILABLE', { cause: error });
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
    }
    if (!response.ok) throw new GlpiError('GLPI_UNAVAILABLE', { httpStatus: response.status });

    const body = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (typeof body?.access_token !== 'string' || body.access_token === '') {
      throw new GlpiError('GLPI_UNAVAILABLE');
    }
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : 300;
    token = { value: body.access_token, expiresAt: now() + seconds * 1000 };
    return token.value;
  }

  function getToken(): Promise<string> {
    if (token && now() < token.expiresAt - TOKEN_MARGIN_MS) return Promise.resolve(token.value);
    refreshing ??= requestToken().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  /** Chamada autenticada. O erro de rede é tratado por quem chama, que sabe se algo foi enviado. */
  async function send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    const bearer = await getToken();
    return doFetch(`${config.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: 'application/json',
        'GLPI-Entity-Recursive': 'true',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  }

  /** Leituras podem repetir uma vez, com token novo, se o GLPI recusar o atual (G.2). */
  async function read(path: string): Promise<Response> {
    let response: Response;
    try {
      response = await send('GET', path);
      if (response.status === 401 || response.status === 403) {
        token = null;
        response = await send('GET', path);
      }
    } catch (error) {
      if (error instanceof GlpiError) throw error;
      throw new GlpiError(isTimeout(error) ? 'GLPI_TIMEOUT' : 'GLPI_UNAVAILABLE', { cause: error });
    }
    return response;
  }

  return {
    async findRequesterId(email) {
      for (const operator of REQUESTER_FILTERS) {
        const filter = encodeURIComponent(`${operator}${rsqlValue(email)}`);
        const response = await read(`/api.php/Administration/User?filter=${filter}&limit=5`);
        if (response.status === 401 || response.status === 403) {
          throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
        }
        if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
        const id = firstUserId(await response.json().catch(() => null));
        if (id !== null) return id;
      }
      return null;
    },

    async createTicket(input: GlpiTicketInput) {
      const payload = {
        name: input.title,
        content: input.content,
        type: 1,
        request_type: { id: config.requestTypeId },
        urgency: input.urgency,
        impact: 3,
        priority: 3,
      };

      let response: Response;
      try {
        response = await send('POST', '/api.php/Assistance/Ticket', payload);
      } catch (error) {
        if (error instanceof GlpiError) throw error; // falha de token: nada foi enviado
        const code = networkErrorCode(error);
        if (code && NOT_SENT_CODES.has(code))
          throw new GlpiError('GLPI_UNAVAILABLE', { cause: error });
        // Prazo estourado ou conexão caída depois de enviar: o chamado pode existir.
        throw new GlpiError('GLPI_TIMEOUT', { cause: error });
      }

      if (response.status === 401 || response.status === 403) {
        token = null;
        throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
      }
      if (response.status === 404) throw new GlpiError('GLPI_NOT_FOUND', { httpStatus: 404 });
      if (response.status >= 500)
        throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
      if (response.status !== 200 && response.status !== 201) {
        throw new GlpiError('GLPI_REJECTED', { httpStatus: response.status });
      }

      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const id = asId(body?.id) ?? asId(body?.ID) ?? asId(body?.ticket_id);
      if (id === null) throw new GlpiError('GLPI_BAD_RESPONSE', { httpStatus: response.status });
      return { ticketId: String(id) };
    },

    async listTickets(requesterId) {
      const filter = encodeURIComponent(`user_recipient.id==${requesterId}`);
      const response = await read(
        `/api.php/Assistance/Ticket?filter=${filter}&sort=${encodeURIComponent('date_mod:desc')}&limit=50`,
      );
      if (response.status === 401 || response.status === 403) {
        throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
      }
      if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
      const body = await response.json().catch(() => null);
      return extractList(body).flatMap((item) => {
        const ticket = toTicket(item);
        return ticket ? [ticket] : [];
      });
    },

    async getTicket(ticketId) {
      const response = await read(`/api.php/Assistance/Ticket/${encodeURIComponent(ticketId)}`);
      if (response.status === 404) return null;
      if (response.status === 401 || response.status === 403) {
        throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
      }
      if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
      return toTicket(
        body && typeof body === 'object' && 'data' in body && body.data ? body.data : body,
      );
    },

    async addPrivateFollowup(ticketId, content) {
      let response: Response;
      try {
        response = await send(
          'POST',
          `/api.php/Assistance/Ticket/${encodeURIComponent(ticketId)}/Timeline/Followup`,
          { content, is_private: true },
        );
      } catch (error) {
        if (error instanceof GlpiError) throw error;
        throw new GlpiError(isTimeout(error) ? 'GLPI_TIMEOUT' : 'GLPI_UNAVAILABLE', {
          cause: error,
        });
      }
      if (response.status === 401 || response.status === 403) {
        token = null;
        throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
      }
      if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
    },

    async listUpdates(ticketId) {
      const base = `/api.php/Assistance/Ticket/${encodeURIComponent(ticketId)}/Timeline`;
      const updates: GlpiUpdate[] = [];
      for (const [kind, path] of [
        ['followup', 'Followup'],
        ['solution', 'Solution'],
      ] as const) {
        const response = await read(`${base}/${path}`);
        if (response.status === 404) return [];
        if (response.status === 401 || response.status === 403) {
          throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
        }
        if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
        for (const item of extractList(await response.json().catch(() => null))) {
          const update = toUpdate(kind, item);
          if (update) updates.push(update);
        }
      }
      return updates;
    },

    async attachRequester(ticketId, requesterId) {
      let response: Response;
      try {
        response = await send(
          'POST',
          `/api.php/Assistance/Ticket/${encodeURIComponent(ticketId)}/TeamMember`,
          {
            type: 'User',
            id: requesterId,
            role: 'requester',
          },
        );
      } catch (error) {
        if (error instanceof GlpiError) throw error;
        throw new GlpiError(isTimeout(error) ? 'GLPI_TIMEOUT' : 'GLPI_UNAVAILABLE', {
          cause: error,
        });
      }
      if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
    },

    /**
     * A API nova do GLPI não recebe arquivo: o envio usa a API legada (ADR-048), numa sessão
     * aberta só para isso, com o mesmo usuário de serviço. O documento é criado já ligado ao
     * chamado (`itemtype` e `items_id`), e a sessão é encerrada no fim, mesmo com falha.
     */
    async attachFile(ticketId: string, file: GlpiFile) {
      const sessionToken = await openLegacySession();
      try {
        const form = new FormData();
        form.set(
          'uploadManifest',
          JSON.stringify({
            input: { name: file.name, itemtype: 'Ticket', items_id: Number(ticketId) },
          }),
        );
        form.set(
          'filename[0]',
          new Blob([new Uint8Array(file.data)], { type: file.mimeType }),
          file.name,
        );
        const response = await legacyRequest('POST', '/Document', {
          headers: { 'Session-Token': sessionToken },
          body: form,
        });
        if (response.status !== 200 && response.status !== 201) {
          throw new GlpiError(response.status >= 500 ? 'GLPI_SERVER' : 'GLPI_REJECTED', {
            httpStatus: response.status,
          });
        }
      } finally {
        await legacyRequest('GET', '/killSession', {
          headers: { 'Session-Token': sessionToken },
        }).catch(() => undefined);
      }
    },
  };

  /** Chamada à API legada. Erros de rede viram `GlpiError`; o status fica para quem chama. */
  async function legacyRequest(
    method: 'GET' | 'POST',
    path: string,
    init: { headers: Record<string, string>; body?: FormData },
  ): Promise<Response> {
    try {
      return await doFetch(`${config.url}${config.legacyApiPath}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(config.appToken ? { 'App-Token': config.appToken } : {}),
          ...init.headers,
        },
        ...(init.body ? { body: init.body } : {}),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      throw new GlpiError(isTimeout(error) ? 'GLPI_TIMEOUT' : 'GLPI_UNAVAILABLE', {
        cause: error,
      });
    }
  }

  /** Abre a sessão na API legada com usuário e senha (login por credenciais). */
  async function openLegacySession(): Promise<string> {
    const basic = Buffer.from(`${config.username}:${config.password}`).toString('base64');
    const response = await legacyRequest('GET', '/initSession', {
      headers: { authorization: `Basic ${basic}` },
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new GlpiError('GLPI_AUTH', { httpStatus: response.status });
    }
    if (!response.ok) throw new GlpiError('GLPI_SERVER', { httpStatus: response.status });
    const body = (await response.json().catch(() => null)) as { session_token?: unknown } | null;
    if (typeof body?.session_token !== 'string' || body.session_token === '') {
      throw new GlpiError('GLPI_BAD_RESPONSE', { httpStatus: response.status });
    }
    return body.session_token;
  }
}
