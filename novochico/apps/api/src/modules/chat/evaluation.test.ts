import type { EvaluationEvent } from '@chicochat/shared';
import { describe, expect, it } from 'vitest';
import { LlmError, type LlmChunk, type LlmClient } from '../../integrations/gemini/llm';
import { captureLogger } from '../../../test/helpers';
import { createEvaluation, runScenario, SCENARIOS, type Scenario } from './evaluation';

/** IA de mentira que responde sempre a mesma coisa e guarda os prompts que recebeu. */
function answering(reply: string | LlmError) {
  const systems: string[] = [];
  const client: LlmClient = {
    generateJson: () => Promise.reject(new Error('não usado')),
    async *streamChat({ system }): AsyncGenerator<LlmChunk> {
      systems.push(system);
      if (reply instanceof LlmError) throw reply;
      yield { type: 'text', text: reply };
      yield { type: 'end' };
    },
  };
  return { client, systems };
}

const signal = new AbortController().signal;
const run = (scenario: Scenario, reply: string, instructions = 'INSTRUCOES-DO-RASCUNHO') => {
  const { client, systems } = answering(reply);
  return runScenario(scenario, { llm: client, summaryLlm: client, instructions, signal }).then(
    (result) => ({ ...result, systems }),
  );
};

describe('runScenario', () => {
  const base: Scenario = { id: 'T', name: 'teste', turns: ['oi'], form: false };

  it('passa quando a resposta cumpre o cenário, e usa as instruções dadas no prompt', async () => {
    const result = await run({ ...base, must: [/impressora/i] }, 'A impressora está ligada?');
    expect(result.problems).toEqual([]);
    expect(result.replies).toEqual(['A impressora está ligada?']);
    expect(result.systems[0]).toContain('INSTRUCOES-DO-RASCUNHO');
  });

  it('aponta formulário, conteúdo obrigatório, proibido e as regras gerais', async () => {
    const result = await run(
      { ...base, form: true, must: [/tomada/], mustNot: [/reinicie/i] },
      'Reinicie o computador. Qual o seu setor? E o modelo?',
    );
    expect(result.problems).toEqual([
      'turno 1: mais de uma pergunta',
      'turno 1: pediu nome, setor ou IP',
      'não liberou o formulário',
      'a resposta não citou: tomada',
      'a resposta não podia citar: reinicie',
    ]);
  });

  it('o relatório mostra o padrão sem as barras de escape', async () => {
    const result = await run({ ...base, must: [/drive\.google\.com|sonner/] }, 'Certo.');
    expect(result.problems).toEqual(['a resposta não citou: drive.google.com ou sonner']);
  });

  it('o cenário com instruções próprias as usa no lugar das do rascunho', async () => {
    const result = await run({ ...base, instructions: 'INSTRUCAO-RUIM' }, 'Certo.');
    expect(result.systems[0]).toContain('INSTRUCAO-RUIM');
    expect(result.systems[0]).not.toContain('INSTRUCOES-DO-RASCUNHO');
  });
});

describe('createEvaluation', () => {
  const scenarios: Scenario[] = [
    { id: 'A', name: 'passa', turns: ['oi'], form: false },
    { id: 'B', name: 'falha', turns: ['oi'], form: false, must: [/tomada/] },
  ];

  async function collect(events: AsyncIterable<EvaluationEvent>) {
    const all: EvaluationEvent[] = [];
    for await (const event of events) all.push(event);
    return all;
  }

  it('entrega o início, um resultado por cenário e o placar', async () => {
    const { client } = answering('Certo, vamos ver.');
    const evaluation = createEvaluation({
      llm: client,
      summaryLlm: client,
      logger: captureLogger().logger,
      scenarios,
      pauseMs: 0,
    });
    const events = await collect(evaluation.start({ instructions: 'x', signal }).events);
    expect(events).toEqual([
      { event: 'start', data: { total: 2 } },
      {
        event: 'result',
        data: { id: 'A', name: 'passa', passed: true, problems: [], replies: [] },
      },
      {
        event: 'result',
        data: {
          id: 'B',
          name: 'falha',
          passed: false,
          problems: ['a resposta não citou: tomada'],
          replies: ['Certo, vamos ver.'],
        },
      },
      { event: 'done', data: { passed: 1, total: 2 } },
    ]);
  });

  it('IA que não responde reprova o cenário e a avaliação segue', async () => {
    const { client } = answering(new LlmError('unavailable', { retryable: false }));
    const log = captureLogger();
    const evaluation = createEvaluation({
      llm: client,
      summaryLlm: client,
      logger: log.logger,
      scenarios,
      pauseMs: 0,
    });
    const events = await collect(evaluation.start({ instructions: 'x', signal }).events);
    const results = events.filter((e) => e.event === 'result');
    expect(results).toHaveLength(2);
    expect(results[0]?.data).toMatchObject({
      passed: false,
      problems: ['A IA não respondeu neste cenário.'],
    });
    expect(events.at(-1)).toEqual({ event: 'done', data: { passed: 0, total: 2 } });
  });

  it('fechar a tela interrompe a avaliação', async () => {
    const { client } = answering('Certo.');
    const controller = new AbortController();
    const evaluation = createEvaluation({
      llm: client,
      summaryLlm: client,
      logger: captureLogger().logger,
      scenarios,
      pauseMs: 0,
    });
    const seen: EvaluationEvent[] = [];
    for await (const event of evaluation.start({ instructions: 'x', signal: controller.signal })
      .events) {
      seen.push(event);
      if (event.event === 'result') controller.abort();
    }
    expect(seen.map((e) => e.event)).toEqual(['start', 'result']);
  });

  it('sem IA configurada, recusa antes de começar', () => {
    const evaluation = createEvaluation({
      llm: null,
      summaryLlm: null,
      logger: captureLogger().logger,
    });
    expect(() => evaluation.start({ instructions: 'x', signal })).toThrow(
      'A IA não está disponível para a avaliação.',
    );
  });

  it('os cenários reais têm identificadores únicos', () => {
    const ids = SCENARIOS.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
